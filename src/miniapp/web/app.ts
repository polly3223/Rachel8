import type {
  AntigravityQuotaBucketSummary,
  AntigravityQuotaGroupSummary,
  AntigravityQuotaStatus,
  CanvasPayload,
  ConnectorSummary,
  HubSnapshot,
  RunSummary,
  TaskSummary,
  VoiceStatus,
  WorkerSummary,
} from "../types.ts";

interface TelegramWebApp {
  initData?: string;
  colorScheme?: "light" | "dark";
  ready(): void;
  expand(): void;
  setBackgroundColor?(color: string): void;
  setHeaderColor?(color: string): void;
  setBottomBarColor?(color: string): void;
  onEvent?(event: string, handler: () => void): void;
  HapticFeedback?: {
    selectionChanged(): void;
    notificationOccurred?(type: "error" | "success" | "warning"): void;
  };
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

type TabId = "todos" | "status" | "canvas";
type ThemeMode = "light" | "dark";

const tg = window.Telegram?.WebApp;

function lockNativeViewportZoom(): void {
  const prevent = (event: Event) => event.preventDefault();
  document.addEventListener("gesturestart", prevent, { passive: false });
  document.addEventListener("gesturechange", prevent, { passive: false });
  document.addEventListener("gestureend", prevent, { passive: false });

  const preventPinch = (event: TouchEvent) => {
    const scale = (event as TouchEvent & { scale?: number }).scale;
    if (event.touches.length > 1 || (typeof scale === "number" && scale !== 1)) {
      event.preventDefault();
    }
  };
  document.addEventListener("touchstart", preventPinch, { passive: false });
  document.addEventListener("touchmove", preventPinch, { passive: false });

  let lastTouchEnd = 0;
  document.addEventListener(
    "touchend",
    (event) => {
      const now = Date.now();
      if (now - lastTouchEnd <= 320) {
        const target = event.target as HTMLElement | null;
        if (
          !target?.closest(
            "button, a, input, textarea, select, [role='tab'], .todo-text, #done-list, iframe",
          )
        ) {
          event.preventDefault();
        }
      }
      lastTouchEnd = now;
    },
    { passive: false },
  );
}

lockNativeViewportZoom();

const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

function getCurrentTheme(): ThemeMode {
  if (tg?.colorScheme === "dark" || tg?.colorScheme === "light") return tg.colorScheme;
  return darkMediaQuery.matches ? "dark" : "light";
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

const livePill = byId<HTMLSpanElement>("live-pill");
const liveLabel = byId<HTMLSpanElement>("live-label");
const banner = byId<HTMLDivElement>("banner");
const footerMeta = byId<HTMLSpanElement>("footer-meta");

const tabTodos = byId<HTMLButtonElement>("tab-todos");
const tabStatus = byId<HTMLButtonElement>("tab-status");
const tabCanvas = byId<HTMLButtonElement>("tab-canvas");
const panelTodos = byId<HTMLDivElement>("panel-todos");
const panelStatus = byId<HTMLDivElement>("panel-status");
const panelCanvas = byId<HTMLDivElement>("panel-canvas");
const todosTabCount = byId<HTMLSpanElement>("todos-tab-count");
const statusTabCount = byId<HTMLSpanElement>("status-tab-count");
const canvasTabDot = byId<HTMLSpanElement>("canvas-tab-dot");

const todosLoading = byId<HTMLDivElement>("todos-loading");
const todosSections = byId<HTMLDivElement>("todos-sections");
const doneAccordion = byId<HTMLElement>("done-accordion");
const doneToggle = byId<HTMLButtonElement>("done-toggle");
const doneBody = byId<HTMLDivElement>("done-body");
const doneSummary = byId<HTMLSpanElement>("done-summary");
const doneList = byId<HTMLUListElement>("done-list");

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
const activeCount = byId<HTMLSpanElement>("active-count");
const activeList = byId<HTMLUListElement>("active-list");
const workersCount = byId<HTMLSpanElement>("workers-count");
const workersList = byId<HTMLUListElement>("workers-list");
const tasksCount = byId<HTMLSpanElement>("tasks-count");
const tasksList = byId<HTMLUListElement>("tasks-list");
const connectorsCount = byId<HTMLSpanElement>("connectors-count");
const connectorsList = byId<HTMLUListElement>("connectors-list");
const recentAccordion = byId<HTMLElement>("recent-accordion");
const recentToggle = byId<HTMLButtonElement>("recent-toggle");
const recentBody = byId<HTMLDivElement>("recent-body");
const recentSummary = byId<HTMLSpanElement>("recent-summary");
const recentList = byId<HTMLUListElement>("recent-list");

const canvasLoading = byId<HTMLDivElement>("canvas-loading");
const canvasEmpty = byId<HTMLElement>("canvas-empty");
const canvasFrame = byId<HTMLIFrameElement>("canvas-frame");

const CANVAS_CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:;">`;
const CANVAS_HEIGHT_MSG_TYPE = "rachel-canvas-height";
const CANVAS_MEASURE_MSG_TYPE = "rachel-canvas-measure";
const SEEN_CANVAS_REV_KEY = "rachel-hub:seen-canvas-rev";
const CANVAS_HEIGHT_SCRIPT = `<script>(()=>{let l=0;const p=()=>{const d=document.documentElement,b=document.body;if(!d||!b||d.clientWidth===0)return;const h=Math.ceil(Math.max(d.offsetHeight,b.offsetHeight,b.scrollHeight));if(h>0&&h!==l){l=h;parent.postMessage({type:"${CANVAS_HEIGHT_MSG_TYPE}",height:h},"*");}};const s=()=>requestAnimationFrame(p);window.addEventListener("load",s);window.addEventListener("resize",s);window.addEventListener("message",(e)=>{if(e.data&&e.data.type==="${CANVAS_MEASURE_MSG_TYPE}"){l=0;s();}});const b=()=>typeof ResizeObserver==="function"&&document.body&&(() =>{const r=new ResizeObserver(s);r.observe(document.documentElement);r.observe(document.body);})();if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",()=>{b();s();},{once:true});}else{b();s();}})();</script>`;
const HTML_OPEN_TAG_RE = /<html\b([^>]*)>/i;
const HEAD_OPEN_TAG_RE = /<head\b[^>]*>/i;
const BODY_CLOSE_TAG_RE = /<\/body>/i;
const HTML_CLOSE_TAG_RE = /<\/html>/i;
const DATA_THEME_ATTR_RE = /\sdata-theme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

function readSeenCanvasRevision(): string | null {
  try {
    const value = window.localStorage.getItem(SEEN_CANVAS_REV_KEY);
    return value && value.trim().length > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeSeenCanvasRevision(revision: string): void {
  try {
    window.localStorage.setItem(SEEN_CANVAS_REV_KEY, revision);
  } catch {
    // Ignore restricted WebView storage contexts
  }
}

let latestCanvasRevision: string | null = null;
let loadedCanvasRevision: string | null = null;
let loadedCanvasHtml: string | null = null;
let seenCanvasRevision: string | null = readSeenCanvasRevision();
let canvasFetchSeq = 0;

function markCanvasSeen(): void {
  if (!latestCanvasRevision || seenCanvasRevision === latestCanvasRevision) return;
  seenCanvasRevision = latestCanvasRevision;
  writeSeenCanvasRevision(latestCanvasRevision);
}

function syncCanvasUnreadDot(): void {
  if (activeTab === "canvas") {
    markCanvasSeen();
  }
  canvasTabDot.hidden =
    latestCanvasRevision === null || latestCanvasRevision === seenCanvasRevision;
}

function appendCanvasScript(doc: string): string {
  if (BODY_CLOSE_TAG_RE.test(doc)) {
    return doc.replace(BODY_CLOSE_TAG_RE, (closeTag) => `${CANVAS_HEIGHT_SCRIPT}${closeTag}`);
  }
  if (HTML_CLOSE_TAG_RE.test(doc)) {
    return doc.replace(HTML_CLOSE_TAG_RE, (closeTag) => `${CANVAS_HEIGHT_SCRIPT}${closeTag}`);
  }
  return `${doc}${CANVAS_HEIGHT_SCRIPT}`;
}

function buildCanvasSrcdoc(rawHtml: string, theme: ThemeMode): string {
  const headInjection = `${CANVAS_CSP_META}<meta name="color-scheme" content="${theme}"><style>:root{color-scheme:${theme};}html,body{height:auto;min-height:0;overflow:hidden;}</style>`;
  if (!HTML_OPEN_TAG_RE.test(rawHtml)) {
    return `<!doctype html><html lang="en" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${headInjection}</head><body>${rawHtml}${CANVAS_HEIGHT_SCRIPT}</body></html>`;
  }
  const themed = rawHtml.replace(HTML_OPEN_TAG_RE, (_match, attrs: string) => {
    const cleaned = attrs.replace(DATA_THEME_ATTR_RE, "");
    return `<html${cleaned} data-theme="${theme}">`;
  });
  const withHead = HEAD_OPEN_TAG_RE.test(themed)
    ? themed.replace(HEAD_OPEN_TAG_RE, (headTag) => `${headTag}${headInjection}`)
    : themed.replace(HTML_OPEN_TAG_RE, (htmlTag) => `${htmlTag}<head>${headInjection}</head>`);
  return appendCanvasScript(withHead);
}

function requestCanvasMeasure(): void {
  if (loadedCanvasHtml === null) return;
  window.requestAnimationFrame(() => {
    canvasFrame.contentWindow?.postMessage({ type: CANVAS_MEASURE_MSG_TYPE }, "*");
  });
}

window.addEventListener("message", (event) => {
  if (event.source !== canvasFrame.contentWindow || event.origin !== "null") return;
  const payload = event.data as { type?: unknown; height?: unknown } | null;
  if (!payload || typeof payload !== "object") return;
  if (payload.type !== CANVAS_HEIGHT_MSG_TYPE) return;
  if (typeof payload.height !== "number" || !Number.isFinite(payload.height)) return;
  const clamped = Math.max(320, Math.min(20_000, Math.ceil(payload.height)));
  canvasFrame.style.blockSize = `${clamped}px`;
});

function syncCanvasTheme(): void {
  if (loadedCanvasHtml === null) return;
  canvasFrame.srcdoc = buildCanvasSrcdoc(loadedCanvasHtml, getCurrentTheme());
}

function syncTelegramChrome(): void {
  if (!tg) return;
  if (tg.colorScheme === "light" || tg.colorScheme === "dark") {
    document.documentElement.style.colorScheme = tg.colorScheme;
  }
  try {
    tg.setBackgroundColor?.("secondary_bg_color");
  } catch {
    /* Unsupported Telegram client version. */
  }
  try {
    tg.setHeaderColor?.("secondary_bg_color");
  } catch {
    /* Unsupported Telegram client version. */
  }
  try {
    tg.setBottomBarColor?.("secondary_bg_color");
  } catch {
    /* Unsupported Telegram client version. */
  }
  syncCanvasTheme();
}

if (tg) {
  tg.ready();
  tg.expand();
  syncTelegramChrome();
  tg.onEvent?.("themeChanged", syncTelegramChrome);
} else {
  const onMediaChange = () => {
    document.documentElement.style.colorScheme = darkMediaQuery.matches ? "dark" : "light";
    syncCanvasTheme();
  };
  onMediaChange();
  darkMediaQuery.addEventListener("change", onMediaChange);
}

function bindDisclosure(button: HTMLButtonElement, body: HTMLDivElement): void {
  const setOpen = (open: boolean) => {
    button.setAttribute("aria-expanded", String(open));
    if (open) {
      body.hidden = false;
    } else {
      body.setAttribute("hidden", "until-found");
    }
  };
  button.addEventListener("click", () => {
    const isOpen = button.getAttribute("aria-expanded") === "true";
    setOpen(!isOpen);
    tg?.HapticFeedback?.selectionChanged();
  });
  body.addEventListener("beforematch", () => setOpen(true));
}

bindDisclosure(doneToggle, doneBody);
bindDisclosure(recentToggle, recentBody);

const tabs: { id: TabId; button: HTMLButtonElement; panel: HTMLDivElement }[] = [
  { id: "todos", button: tabTodos, panel: panelTodos },
  { id: "canvas", button: tabCanvas, panel: panelCanvas },
  { id: "status", button: tabStatus, panel: panelStatus },
];

let activeTab: TabId = "todos";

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
  if (changed && options.haptic) {
    tg?.HapticFeedback?.selectionChanged();
  }
  if (nextId === "canvas") {
    syncCanvasUnreadDot();
    requestCanvasMeasure();
  }
}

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

function setConnectionState(state: "live" | "connecting" | "error", text: string): void {
  livePill.className = `live-inline ${state}`;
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

const INLINE_MD_TOKEN_RE = /(\*\*[\s\S]+?\*\*|`[^`]+`|\*[^*\n]+\*)/g;
const LINE_SPLIT_RE = /\r?\n/;
const TRAILING_DOT_ZERO_RE = /\.0$/;
const CLAUDE_OR_GPT_MODEL_RE = /claude|gpt|codex/i;
const CLAUDE_OR_GPT_GROUP_RE = /claude|gpt/i;
const GEMINI_GROUP_RE = /gemini/i;

function appendInlineMarkdown(parent: Node, text: string): void {
  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_MD_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      parent.appendChild(document.createTextNode(text.slice(lastIndex, start)));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      const strong = document.createElement("strong");
      appendInlineMarkdown(strong, token.slice(2, -2));
      parent.appendChild(strong);
    } else if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      const code = document.createElement("code");
      code.textContent = token.slice(1, -1);
      parent.appendChild(code);
    } else if (token.startsWith("*") && token.endsWith("*") && token.length > 2) {
      const em = document.createElement("em");
      appendInlineMarkdown(em, token.slice(1, -1));
      parent.appendChild(em);
    } else {
      parent.appendChild(document.createTextNode(token));
    }
    lastIndex = start + token.length;
  }
  if (lastIndex < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

function renderRichInline(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  appendInlineMarkdown(fragment, text);
  return fragment;
}

const ROME_TZ = "Europe/Rome";

const romeDayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: ROME_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const utcDayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "UTC",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const romeClockFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: ROME_TZ,
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const romeMonthDayFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: ROME_TZ,
  month: "short",
  day: "numeric",
});

function formatClock(timestamp: number, timeZone = ROME_TZ): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(new Date(timestamp));
  } catch {
    return "";
  }
}

function formatDateTime(timestamp: number, timeZone = ROME_TZ): string {
  try {
    const datePart = new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      timeZone,
    }).format(new Date(timestamp));
    return `${datePart}, ${formatClock(timestamp, timeZone)}`;
  } catch {
    return new Date(timestamp).toLocaleString("en-US");
  }
}

function nextCalendarDayKey(dayKey: string): string {
  const noonUtc = Date.parse(`${dayKey}T12:00:00Z`);
  if (!Number.isFinite(noonUtc)) return "";
  return utcDayFormatter.format(new Date(noonUtc + 86_400_000));
}

function formatQuotaReset(timestamp: number | null): string {
  if (!timestamp) return "";
  try {
    const targetDate = new Date(timestamp);
    const clock = romeClockFormatter.format(targetDate);
    const todayKey = romeDayFormatter.format(new Date());
    const targetKey = romeDayFormatter.format(targetDate);
    if (targetKey === todayKey) return `Resets today ${clock}`;
    if (targetKey === nextCalendarDayKey(todayKey)) return `Resets tomorrow ${clock}`;
    return `Resets ${romeMonthDayFormatter.format(targetDate)}, ${clock}`;
  } catch {
    return "";
  }
}

function formatCompactLeft(remaining: number, limit: number): string {
  if (limit <= 0) return "Credits";
  if (remaining >= 1_000) {
    const compact = (remaining / 1_000).toFixed(1).replace(TRAILING_DOT_ZERO_RE, "");
    return `${compact}k left`;
  }
  return `${Math.max(0, Math.round(remaining))} left`;
}

function remainingQuotaTone(remainingPercent: number): "ok" | "warn" | "err" {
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

function stateBadge(state: string): { label: string; tone: string } {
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
      return { label: "Cancelled", tone: "" };
    default:
      return { label: state, tone: "" };
  }
}

function connectorBadge(state: ConnectorSummary["state"]): { label: string; tone: string } {
  switch (state) {
    case "connected":
      return { label: "Connected", tone: "ok" };
    case "pending":
      return { label: "Pending", tone: "warn" };
    case "disabled":
      return { label: "Disabled", tone: "" };
    case "setup":
      return { label: "Setup", tone: "" };
  }
}

function createEmptyRow(text: string): HTMLLIElement {
  const li = document.createElement("li");
  li.dataset["empty"] = "1";
  const p = document.createElement("p");
  p.className = "empty-row";
  p.textContent = text;
  li.appendChild(p);
  return li;
}

function createStatusRow(
  title: string,
  subtitle: string,
  badge: { label: string; tone: string },
): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "status-row";

  const main = document.createElement("div");
  main.className = "row-main";

  const titleEl = document.createElement("div");
  titleEl.className = "row-title";
  titleEl.textContent = title;
  main.appendChild(titleEl);

  if (subtitle) {
    const subEl = document.createElement("div");
    subEl.className = "row-sub";
    subEl.textContent = subtitle;
    main.appendChild(subEl);
  }

  const pill = document.createElement("span");
  pill.className = badge.tone ? `pill ${badge.tone}` : "pill";
  pill.textContent = badge.label;

  li.append(main, pill);
  return li;
}

let hasRendered = false;
let lastTodosJson = "";
let todoRenderSeq = 0;
const lastEngineValues = new Map<string, string>();
let lastAntigravityKey = "";
let lastVoiceKey = "";
const lastVoiceCells = new Map<string, string>();
let lastActiveJson = "";
let lastWorkersJson = "";
let lastTasksJson = "";
let lastConnectorsJson = "";
let lastRecentJson = "";
const knownDoneKeys = new Set<string>();
const listSeq = new WeakMap<HTMLUListElement, number>();

interface LiveItemSpec<T> {
  key: string;
  hash: string;
  data: T;
}

interface ReconcileResult {
  added: number;
  updated: number;
  removed: number;
  changed: boolean;
}

interface ReconcileListOptions<T> {
  list: HTMLUListElement;
  items: LiveItemSpec<T>[];
  emptyText?: string;
  isLiveUpdate: boolean;
  createRow: (item: T) => HTMLLIElement;
  exitClass?: (key: string, row: HTMLLIElement) => "live-exit" | "live-exit-done";
}

function forceReflow(element: HTMLElement): number {
  return element.offsetHeight;
}

function triggerFlash(element: HTMLElement): void {
  element.classList.remove("live-flash");
  forceReflow(element);
  element.classList.add("live-flash");
  element.addEventListener("animationend", () => element.classList.remove("live-flash"), {
    once: true,
  });
}

function pulseHaptic(): void {
  if (tg?.HapticFeedback?.notificationOccurred) {
    tg.HapticFeedback.notificationOccurred("success");
  } else {
    tg?.HapticFeedback?.selectionChanged();
  }
}

async function waitForExitAnimations(elements: HTMLElement[]): Promise<void> {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const running = elements.flatMap((element) =>
    element.getAnimations().filter((animation) => animation instanceof CSSTransition),
  );
  if (running.length === 0) return;
  await Promise.race([
    Promise.allSettled(running.map((animation) => animation.finished)),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, 650);
    }),
  ]);
}

function cancelRevivedClosings(
  elements: HTMLElement[],
  nextKeys: Set<string>,
  dataKey: string,
): void {
  for (const el of elements) {
    const key = el.dataset[dataKey] ?? "";
    if (el.dataset["closing"] === "1" && nextKeys.has(key)) {
      el.removeAttribute("data-closing");
      el.classList.remove("live-exit", "live-exit-done");
    }
  }
}

async function exitRemovedRows<T>(
  list: HTMLUListElement,
  allRemoved: HTMLLIElement[],
  seq: number,
  options: Pick<ReconcileListOptions<T>, "isLiveUpdate" | "exitClass">,
): Promise<boolean> {
  const newlyExiting = allRemoved.filter((row) => row.dataset["closing"] !== "1");
  if (allRemoved.length > 0 && options.isLiveUpdate) {
    for (const row of newlyExiting) {
      row.dataset["closing"] = "1";
      const cls = options.exitClass
        ? options.exitClass(row.dataset["liveKey"] ?? "", row)
        : "live-exit";
      row.classList.remove("live-new", "live-flash");
      row.classList.add(cls);
    }
    if (newlyExiting.length > 0) forceReflow(list);
    await waitForExitAnimations(allRemoved);
    if (listSeq.get(list) !== seq) return false;
  }
  for (const row of allRemoved) row.remove();
  return true;
}

function renderEmptyListState(list: HTMLUListElement, emptyText: string | undefined): void {
  if (!emptyText) {
    list.replaceChildren();
    return;
  }
  const currentEmpty = list.querySelector<HTMLLIElement>(":scope > li[data-empty='1']");
  if (currentEmpty?.textContent !== emptyText || list.children.length !== 1) {
    list.replaceChildren(createEmptyRow(emptyText));
  }
}

function indexLiveRows(list: HTMLUListElement): Map<string, HTMLLIElement> {
  const byKey = new Map<string, HTMLLIElement>();
  for (const child of [...list.children]) {
    if (
      child instanceof HTMLLIElement &&
      child.dataset["liveKey"] &&
      child.dataset["closing"] !== "1"
    ) {
      byKey.set(child.dataset["liveKey"], child);
    }
  }
  return byKey;
}

function updateExistingListRow<T>(
  list: HTMLUListElement,
  existing: HTMLLIElement,
  spec: LiveItemSpec<T>,
  anchorIndex: number,
  options: Pick<ReconcileListOptions<T>, "isLiveUpdate" | "createRow">,
): boolean {
  const targetAtPos = list.children[anchorIndex] ?? null;
  if (targetAtPos !== existing) list.insertBefore(existing, targetAtPos);
  if (existing.dataset["liveHash"] === spec.hash) return false;
  const fresh = options.createRow(spec.data);
  existing.className = fresh.className;
  existing.replaceChildren(...fresh.childNodes);
  existing.dataset["liveHash"] = spec.hash;
  if (options.isLiveUpdate) triggerFlash(existing);
  return true;
}

function syncOrderedListRows<T>(
  list: HTMLUListElement,
  items: LiveItemSpec<T>[],
  byKey: Map<string, HTMLLIElement>,
  options: Pick<ReconcileListOptions<T>, "isLiveUpdate" | "createRow">,
): { added: number; updated: number } {
  let added = 0;
  let updated = 0;
  for (const [anchorIndex, spec] of items.entries()) {
    const existing = byKey.get(spec.key);
    if (existing) {
      if (updateExistingListRow(list, existing, spec, anchorIndex, options)) updated += 1;
      continue;
    }
    const fresh = options.createRow(spec.data);
    fresh.dataset["liveKey"] = spec.key;
    fresh.dataset["liveHash"] = spec.hash;
    if (options.isLiveUpdate) fresh.classList.add("live-new");
    list.insertBefore(fresh, list.children[anchorIndex] ?? null);
    added += 1;
  }
  return { added, updated };
}

function sweepStaleLiveElements(
  container: HTMLElement,
  nextKeys: Set<string>,
  dataKey: string,
): void {
  for (const child of [...container.children]) {
    if (!(child instanceof HTMLElement)) continue;
    const key = child.dataset[dataKey];
    if (key && (!nextKeys.has(key) || child.dataset["closing"] === "1")) {
      child.remove();
    }
  }
}

async function reconcileKeyedList<T>(options: ReconcileListOptions<T>): Promise<ReconcileResult> {
  const { list, items, emptyText, isLiveUpdate, createRow, exitClass } = options;
  const seq = (listSeq.get(list) ?? 0) + 1;
  listSeq.set(list, seq);

  const nextKeys = new Set(items.map((item) => item.key));
  const existingRows = [...list.children].filter(
    (child): child is HTMLLIElement =>
      child instanceof HTMLLIElement && Boolean(child.dataset["liveKey"]),
  );

  cancelRevivedClosings(existingRows, nextKeys, "liveKey");

  // Track ALL rows absent from nextKeys, including already-closing rows from a superseded SSE
  // pass, so rapid back-to-back updates can never orphan invisible closing nodes.
  const allRemoved = existingRows.filter((row) => !nextKeys.has(row.dataset["liveKey"] ?? ""));
  const stillCurrent = await exitRemovedRows(list, allRemoved, seq, { isLiveUpdate, exitClass });
  if (!stillCurrent) return { added: 0, updated: 0, removed: 0, changed: false };

  if (items.length === 0) {
    renderEmptyListState(list, emptyText);
    return { added: 0, updated: 0, removed: allRemoved.length, changed: allRemoved.length > 0 };
  }

  for (const emptyEl of list.querySelectorAll(":scope > li[data-empty='1']")) {
    emptyEl.remove();
  }

  const byKey = indexLiveRows(list);
  const { added, updated } = syncOrderedListRows(list, items, byKey, { isLiveUpdate, createRow });
  sweepStaleLiveElements(list, nextKeys, "liveKey");

  return {
    added,
    updated,
    removed: allRemoved.length,
    changed: added + updated + allRemoved.length > 0,
  };
}

function createTodoRow(item: string): HTMLLIElement {
  const li = document.createElement("li");
  li.className = "todo-item";

  const dot = document.createElement("span");
  dot.className = "dot";
  dot.setAttribute("aria-hidden", "true");

  const body = document.createElement("div");
  body.className = "todo-text";
  const lines = item.split("\n");
  const mainLine = lines[0] ?? "";
  body.appendChild(renderRichInline(mainLine));

  const subLines = lines.slice(1).filter((line) => line.length > 0);
  if (subLines.length > 0) {
    const subList = document.createElement("ul");
    subList.className = "todo-sublist";
    for (const sub of subLines) {
      const subLi = document.createElement("li");
      subLi.appendChild(renderRichInline(sub.startsWith("- ") ? sub.slice(2) : sub));
      subList.appendChild(subLi);
    }
    body.appendChild(subList);
  }

  li.append(dot, body);
  return li;
}

function createDoneRow(item: string): HTMLLIElement {
  const li = document.createElement("li");
  li.appendChild(renderRichInline(item));
  return li;
}

function createTodoSectionCard(title: string, count: number): HTMLElement {
  const card = document.createElement("section");
  card.className = "card";
  card.dataset["sectionKey"] = title;

  const head = document.createElement("div");
  head.className = "card-head";

  const heading = document.createElement("h2");
  heading.textContent = title;

  const countEl = document.createElement("span");
  countEl.className = "card-count";
  countEl.textContent = String(count);

  head.append(heading, countEl);
  const ul = document.createElement("ul");
  ul.className = "item-list";
  card.append(head, ul);
  return card;
}

function buildTodoItemSpecs(sectionTitle: string, items: string[]): LiveItemSpec<string>[] {
  const seenHeads = new Map<string, number>();
  return items.map((item) => {
    const head = item.split("\n")[0] ?? item;
    const dupIdx = seenHeads.get(head) ?? 0;
    seenHeads.set(head, dupIdx + 1);
    return {
      key: dupIdx === 0 ? `${sectionTitle}\0${head}` : `${sectionTitle}\0${head}\0${dupIdx}`,
      hash: item,
      data: item,
    };
  });
}

async function exitRemovedSectionCards(
  nextSectionTitles: Set<string>,
  seq: number,
  isLiveUpdate: boolean,
  movedToDone: boolean,
): Promise<{ stillCurrent: boolean; changed: boolean }> {
  const existingCards = [...todosSections.children].filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement && Boolean(child.dataset["sectionKey"]),
  );
  cancelRevivedClosings(existingCards, nextSectionTitles, "sectionKey");
  const allRemovedCards = existingCards.filter(
    (card) => !nextSectionTitles.has(card.dataset["sectionKey"] ?? ""),
  );
  const newlyExitingCards = allRemovedCards.filter((card) => card.dataset["closing"] !== "1");

  let changed = false;
  if (allRemovedCards.length > 0 && isLiveUpdate) {
    for (const card of newlyExitingCards) {
      card.dataset["closing"] = "1";
      card.classList.remove("live-new", "live-flash");
      card.classList.add(movedToDone ? "live-exit-done" : "live-exit");
    }
    if (newlyExitingCards.length > 0) forceReflow(todosSections);
    await waitForExitAnimations(allRemovedCards);
    if (seq !== todoRenderSeq) return { stillCurrent: false, changed: false };
    changed = true;
  }
  for (const card of allRemovedCards) card.remove();
  return { stillCurrent: true, changed };
}

function indexVisibleSectionCards(): Map<string, HTMLElement> {
  const cardsByTitle = new Map<string, HTMLElement>();
  for (const child of [...todosSections.children]) {
    if (
      child instanceof HTMLElement &&
      child.dataset["sectionKey"] &&
      child.dataset["closing"] !== "1"
    ) {
      cardsByTitle.set(child.dataset["sectionKey"], child);
    }
  }
  return cardsByTitle;
}

function syncTodoSectionCard(
  section: HubSnapshot["todos"]["sections"][number],
  cardIdx: number,
  cardsByTitle: Map<string, HTMLElement>,
  isLiveUpdate: boolean,
): { card: HTMLElement; isNewCard: boolean; cardChanged: boolean } {
  const existing = cardsByTitle.get(section.title);
  if (existing) {
    const atPos = todosSections.children[cardIdx] ?? null;
    if (atPos !== existing) todosSections.insertBefore(existing, atPos);
    const countEl = existing.querySelector<HTMLSpanElement>(".card-count");
    const nextCountText = String(section.items.length);
    if (countEl && countEl.textContent !== nextCountText) {
      countEl.textContent = nextCountText;
      if (isLiveUpdate) triggerFlash(countEl);
    }
    return { card: existing, isNewCard: false, cardChanged: false };
  }
  const fresh = createTodoSectionCard(section.title, section.items.length);
  if (isLiveUpdate) fresh.classList.add("live-new");
  todosSections.insertBefore(fresh, todosSections.children[cardIdx] ?? null);
  return { card: fresh, isNewCard: true, cardChanged: isLiveUpdate };
}

async function reconcileVisibleTodoSections(
  visibleSections: HubSnapshot["todos"]["sections"],
  nextSectionTitles: Set<string>,
  seq: number,
  isLiveUpdate: boolean,
  movedToDone: boolean,
): Promise<{ stillCurrent: boolean; changed: boolean }> {
  if (visibleSections.length === 0) {
    const existingEmpty = todosSections.querySelector(":scope > .empty-box");
    if (!existingEmpty || todosSections.children.length !== 1) {
      const empty = document.createElement("div");
      empty.className = "empty-box";
      empty.textContent = "No open to-dos";
      todosSections.replaceChildren(empty);
    }
    return { stillCurrent: true, changed: false };
  }

  for (const emptyBox of todosSections.querySelectorAll(":scope > .empty-box")) {
    emptyBox.remove();
  }
  const cardsByTitle = indexVisibleSectionCards();
  const listJobs: Promise<ReconcileResult>[] = [];
  let changed = false;

  for (const [cardIdx, section] of visibleSections.entries()) {
    const { card, isNewCard, cardChanged } = syncTodoSectionCard(
      section,
      cardIdx,
      cardsByTitle,
      isLiveUpdate,
    );
    if (cardChanged) changed = true;
    const ul = card.querySelector<HTMLUListElement>("ul.item-list");
    if (!ul) continue;
    listJobs.push(
      reconcileKeyedList({
        list: ul,
        items: buildTodoItemSpecs(section.title, section.items),
        isLiveUpdate: isLiveUpdate && !isNewCard,
        createRow: createTodoRow,
        exitClass: () => (movedToDone ? "live-exit-done" : "live-exit"),
      }),
    );
  }

  const results = await Promise.all(listJobs);
  if (seq !== todoRenderSeq) return { stillCurrent: false, changed: false };
  if (results.some((res) => res.changed)) changed = true;
  sweepStaleLiveElements(todosSections, nextSectionTitles, "sectionKey");
  return { stillCurrent: true, changed };
}

async function renderRecentDone(
  recentDone: string[],
  seq: number,
  isLiveUpdate: boolean,
): Promise<{ stillCurrent: boolean; changed: boolean }> {
  if (recentDone.length === 0) {
    doneAccordion.hidden = true;
    doneList.replaceChildren();
    return { stillCurrent: true, changed: false };
  }
  doneAccordion.hidden = false;
  doneSummary.textContent = `Recently completed (${recentDone.length})`;
  const doneRes = await reconcileKeyedList({
    list: doneList,
    items: recentDone.map((item) => ({ key: item, hash: item, data: item })),
    isLiveUpdate,
    createRow: createDoneRow,
  });
  if (seq !== todoRenderSeq) return { stillCurrent: false, changed: false };
  if (isLiveUpdate && doneRes.added > 0) triggerFlash(doneToggle);
  return { stillCurrent: true, changed: doneRes.changed };
}

async function renderTodos(snapshot: HubSnapshot, isLiveUpdate: boolean): Promise<boolean> {
  const todosJson = JSON.stringify(snapshot.todos);
  if (todosJson === lastTodosJson) return false;
  lastTodosJson = todosJson;
  const seq = ++todoRenderSeq;

  const { todos } = snapshot;
  const movedToDone =
    isLiveUpdate &&
    todos.recentDone.some((doneItem) => !knownDoneKeys.has(doneItem) && doneItem.length > 0);
  const visibleSections = todos.sections.filter((section) => section.items.length > 0);
  const nextSectionTitles = new Set(visibleSections.map((section) => section.title));

  todosLoading.hidden = true;
  todosSections.hidden = false;

  const prevOpenCount = todosTabCount.textContent;
  todosTabCount.textContent = String(todos.openCount);
  todosTabCount.hidden = false;

  const exitState = await exitRemovedSectionCards(
    nextSectionTitles,
    seq,
    isLiveUpdate,
    movedToDone,
  );
  if (!exitState.stillCurrent) return false;

  const sectionState = await reconcileVisibleTodoSections(
    visibleSections,
    nextSectionTitles,
    seq,
    isLiveUpdate,
    movedToDone,
  );
  if (!sectionState.stillCurrent) return false;

  const doneState = await renderRecentDone(todos.recentDone, seq, isLiveUpdate);
  if (!doneState.stillCurrent) return false;

  knownDoneKeys.clear();
  for (const key of todos.recentDone) knownDoneKeys.add(key);

  const anyChange =
    exitState.changed ||
    sectionState.changed ||
    doneState.changed ||
    (isLiveUpdate && prevOpenCount !== String(todos.openCount));
  if (isLiveUpdate && anyChange && activeTab !== "todos") {
    triggerFlash(todosTabCount.hidden ? tabTodos : todosTabCount);
  }

  return anyChange;
}

function renderRunItem(run: RunSummary): HTMLLIElement {
  const prefix = run.workerId
    ? `Worker #${run.workerId}`
    : run.kind === "telegram"
      ? "Chat"
      : "Task";
  const timeText = run.startedAt
    ? `started ${formatClock(run.startedAt)}`
    : `created ${formatClock(run.createdAt)}`;
  const subtitle = `${run.activity} (${timeText})`;
  return createStatusRow(`${prefix} #${run.id}`, subtitle, stateBadge(run.state));
}

function renderWorkerItem(worker: WorkerSummary): HTMLLIElement {
  const badge =
    worker.stopped && worker.state !== "succeeded"
      ? { label: "Stopped", tone: "" }
      : stateBadge(worker.state);
  const parts = [`turns ${worker.turns}/${worker.maxTurns}`];
  if (worker.activity && worker.activity !== worker.state) parts.push(worker.activity);
  return createStatusRow(worker.name, parts.join(" · "), badge);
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
  const li = document.createElement("li");
  const badge = stateBadge(run.state);
  const kindLabel = run.workerId
    ? `Worker #${run.workerId}`
    : run.kind === "telegram"
      ? "Chat"
      : "Task";
  li.textContent = `#${run.id} (${kindLabel}) · ${badge.label} · ${formatClock(run.createdAt)}`;
  return li;
}

function createMetaCell(cell: { key: string; label: string; value: string }): HTMLDivElement {
  const box = document.createElement("div");
  box.className = "meta-cell";
  box.dataset["cellKey"] = cell.key;
  const lbl = document.createElement("span");
  lbl.className = "meta-label";
  lbl.textContent = cell.label;
  const val = document.createElement("span");
  val.className = "meta-value";
  val.textContent = cell.value;
  val.title = cell.value;
  box.append(lbl, val);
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
  cells: { key: string; label: string; value: string }[],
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

interface QuotaRowSpec {
  label: string;
  resetText: string;
  remainingPercent: number;
  ariaLabel: string;
}

function createQuotaRow(spec: QuotaRowSpec): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "quota-row";

  const meta = document.createElement("div");
  meta.className = "quota-row-meta";

  const left = document.createElement("div");
  left.className = "quota-row-left";

  const labelEl = document.createElement("span");
  labelEl.className = "quota-label";
  labelEl.textContent = spec.label;
  left.appendChild(labelEl);

  if (spec.resetText) {
    const resetEl = document.createElement("span");
    resetEl.className = "quota-reset";
    resetEl.textContent = spec.resetText;
    left.appendChild(resetEl);
  }

  const clamped = Math.min(100, Math.max(0, spec.remainingPercent));
  const pctRounded = Math.round(clamped);
  const tone = remainingQuotaTone(clamped);
  const pctEl = document.createElement("span");
  pctEl.className = `quota-pct ${tone}`;
  pctEl.textContent = `${pctRounded}%`;

  meta.append(left, pctEl);

  const progress = document.createElement("progress");
  progress.className = `quota-bar ${tone}`;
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
  const matcher = CLAUDE_OR_GPT_MODEL_RE.test(model) ? CLAUDE_OR_GPT_GROUP_RE : GEMINI_GROUP_RE;
  return groups.find((group) => matcher.test(group.name)) ?? groups[0] ?? null;
}

function renderEngineQuotaSection(
  provider: string,
  model: string,
  quota: AntigravityQuotaStatus | null,
  isLiveUpdate: boolean,
): boolean {
  if (provider !== "antigravity") {
    engineQuota.hidden = true;
    lastAntigravityKey = "";
    return false;
  }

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

  const cells = [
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

function syncCountLabel(el: HTMLSpanElement, nextText: string, isLiveUpdate: boolean): void {
  const prev = el.textContent;
  el.textContent = nextText;
  if (isLiveUpdate && prev !== nextText) triggerFlash(el);
}

function enqueueStatusListJobs(
  status: HubSnapshot["status"],
  connectedCount: number,
  isLiveUpdate: boolean,
): Promise<boolean>[] {
  const succeededRecentRunIds = new Set(
    status.recentRuns.filter((run) => run.state === "succeeded").map((run) => String(run.id)),
  );
  const succeededRecentWorkerIds = new Set(
    status.recentRuns
      .filter((run) => run.state === "succeeded" && run.workerId !== null)
      .map((run) => String(run.workerId)),
  );
  const jobs: Promise<boolean>[] = [];

  const activeJson = JSON.stringify(status.activeRuns);
  if (activeJson !== lastActiveJson) {
    lastActiveJson = activeJson;
    syncCountLabel(activeCount, String(status.activeRuns.length), isLiveUpdate);
    jobs.push(
      reconcileKeyedList({
        list: activeList,
        items: status.activeRuns.map((run) => ({
          key: String(run.id),
          hash: `${run.state}|${run.activity}|${run.startedAt ?? ""}`,
          data: run,
        })),
        emptyText: "No active runs right now",
        isLiveUpdate,
        createRow: renderRunItem,
        exitClass: (key) => (succeededRecentRunIds.has(key) ? "live-exit-done" : "live-exit"),
      }).then((res) => res.changed),
    );
  }

  const workersJson = JSON.stringify(status.workers);
  if (workersJson !== lastWorkersJson) {
    lastWorkersJson = workersJson;
    syncCountLabel(workersCount, String(status.workers.length), isLiveUpdate);
    jobs.push(
      reconcileKeyedList({
        list: workersList,
        items: status.workers.map((worker) => ({
          key: String(worker.id),
          hash: `${worker.name}|${worker.state}|${worker.activity}|${worker.turns}/${worker.maxTurns}|${worker.stopped}`,
          data: worker,
        })),
        emptyText: "No active workers right now",
        isLiveUpdate,
        createRow: renderWorkerItem,
        exitClass: (key) => (succeededRecentWorkerIds.has(key) ? "live-exit-done" : "live-exit"),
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
    syncCountLabel(connectorsCount, `${connectedCount}/${status.connectors.length}`, isLiveUpdate);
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

async function renderStatus(snapshot: HubSnapshot, isLiveUpdate: boolean): Promise<boolean> {
  const { status } = snapshot;
  statusLoading.hidden = true;
  statusContent.hidden = false;

  const activeTotal = status.activeRuns.length;
  statusTabCount.hidden = activeTotal === 0;
  if (activeTotal > 0) statusTabCount.textContent = String(activeTotal);

  let anyChanged = false;
  const connectedCount = status.connectors.filter((item) => item.state === "connected").length;
  const modelLabel = status.effort ? `${status.model} ${status.effort}` : status.model;
  const cells = [
    { key: "provider", label: "Provider", value: status.provider },
    { key: "model", label: "Model", value: modelLabel },
  ];
  if (syncMetaGrid(engineGrid, cells, lastEngineValues, isLiveUpdate)) anyChanged = true;
  if (
    renderEngineQuotaSection(status.provider, status.model, status.antigravityQuota, isLiveUpdate)
  ) {
    anyChanged = true;
  }
  if (renderVoiceSection(status.voice, isLiveUpdate)) anyChanged = true;

  const jobs = enqueueStatusListJobs(status, connectedCount, isLiveUpdate);
  const recentJob = enqueueRecentRunsJob(status.recentRuns, isLiveUpdate);
  if (recentJob !== null) jobs.push(recentJob);

  const sectionChanges = await Promise.all(jobs);
  if (sectionChanges.some(Boolean)) anyChanged = true;

  if (isLiveUpdate && anyChanged && activeTab !== "status") {
    triggerFlash(statusTabCount.hidden ? tabStatus : statusTabCount);
  }

  return anyChanged;
}

function clearCanvasStage(): boolean {
  const hadCanvas = loadedCanvasRevision !== null || latestCanvasRevision !== null;
  canvasFetchSeq += 1;
  latestCanvasRevision = null;
  loadedCanvasRevision = null;
  loadedCanvasHtml = null;
  syncCanvasUnreadDot();
  canvasFrame.hidden = true;
  canvasEmpty.hidden = false;
  canvasFrame.removeAttribute("srcdoc");
  canvasFrame.style.removeProperty("block-size");
  return hadCanvas;
}

async function fetchAndRenderCanvas(isLiveUpdate: boolean): Promise<boolean> {
  const initData = tg?.initData ?? "";
  if (!initData) return false;
  const seq = ++canvasFetchSeq;

  try {
    const response = await fetch("/api/canvas", {
      method: "GET",
      headers: { "X-Telegram-Init-Data": initData },
      cache: "no-store",
    });
    if (seq !== canvasFetchSeq || !response.ok) return false;
    const payload = (await response.json()) as CanvasPayload;
    if (seq !== canvasFetchSeq) return false;
    if (!(payload.canvas && payload.html !== null)) {
      return clearCanvasStage();
    }
    latestCanvasRevision = payload.canvas.revision;
    loadedCanvasRevision = payload.canvas.revision;
    loadedCanvasHtml = payload.html;
    syncCanvasUnreadDot();
    canvasEmpty.hidden = true;
    canvasFrame.hidden = false;
    canvasFrame.title = payload.canvas.title || "Rachel Canvas";
    canvasFrame.srcdoc = buildCanvasSrcdoc(payload.html, getCurrentTheme());
    if (activeTab === "canvas") requestCanvasMeasure();
    if (isLiveUpdate && activeTab !== "canvas") {
      triggerFlash(tabCanvas);
    }
    return true;
  } catch {
    return false;
  }
}

async function renderCanvas(snapshot: HubSnapshot, isLiveUpdate: boolean): Promise<boolean> {
  canvasLoading.hidden = true;
  if (!snapshot.canvas) {
    const cleared = clearCanvasStage();
    if (isLiveUpdate && cleared && activeTab !== "canvas") {
      triggerFlash(tabCanvas);
    }
    return cleared;
  }

  latestCanvasRevision = snapshot.canvas.revision;
  syncCanvasUnreadDot();
  canvasEmpty.hidden = true;
  canvasFrame.hidden = false;
  canvasFrame.title = snapshot.canvas.title || "Rachel Canvas";

  if (snapshot.canvas.revision === loadedCanvasRevision) return false;
  return await fetchAndRenderCanvas(isLiveUpdate);
}

function renderSnapshot(snapshot: HubSnapshot): void {
  showBanner(null);
  const isLiveUpdate = hasRendered;
  hasRendered = true;
  Promise.all([
    renderStatus(snapshot, isLiveUpdate),
    renderTodos(snapshot, isLiveUpdate),
    renderCanvas(snapshot, isLiveUpdate),
  ])
    .then(([statusChanged, todosChanged, canvasChanged]) => {
      if (isLiveUpdate && (todosChanged || statusChanged || canvasChanged)) pulseHaptic();
    })
    .catch(() => undefined);
  const parts: string[] = [];
  const syncedClock = formatClock(snapshot.generatedAt);
  if (syncedClock) parts.push(`Updated ${syncedClock}`);
  if (snapshot.todos.lastUpdated) parts.push(`To-Do ${snapshot.todos.lastUpdated}`);
  footerMeta.textContent = parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

const STREAM_STALE_MS = 45_000;
let streamAbort: AbortController | null = null;
let reconnectTimer: number | null = null;
let staleTimer: number | null = null;
let reconnectDelayMs = 1000;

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
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 10_000);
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

function hideAllLoaders(): void {
  todosLoading.hidden = true;
  statusLoading.hidden = true;
  canvasLoading.hidden = true;
}

async function connectStream(): Promise<void> {
  stopStream();
  const initData = tg?.initData ?? "";
  if (!initData) {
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
      setConnectionState("error", "Access denied");
      hideAllLoaders();
      showBanner("Telegram session is invalid or expired. Reopen Rachel Hub from chat.");
      return;
    }

    if (!(response.ok && response.body)) {
      throw new Error(`HTTP ${response.status}`);
    }

    reconnectDelayMs = 1000;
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
    reconnectDelayMs = 1000;
    startStream();
  } else {
    stopStream();
  }
});

window.addEventListener("pageshow", (event) => {
  if (event.persisted || streamAbort === null) {
    reconnectDelayMs = 1000;
    startStream();
  }
});

window.addEventListener("focus", () => {
  if (document.visibilityState === "visible" && streamAbort === null) {
    reconnectDelayMs = 1000;
    startStream();
  }
});

window.addEventListener("online", () => {
  reconnectDelayMs = 1000;
  startStream();
});

window.addEventListener("pagehide", stopStream);

startStream();
