import type { ConnectorSummary, HubSnapshot, RunSummary, TaskSummary, WorkerSummary } from "../types.ts";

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

type TabId = "todos" | "status";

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
        if (!target?.closest("button, a, input, textarea, select, [role='tab']")) {
          event.preventDefault();
        }
      }
      lastTouchEnd = now;
    },
    { passive: false },
  );
}

lockNativeViewportZoom();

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
}

if (tg) {
  tg.ready();
  tg.expand();
  syncTelegramChrome();
  tg.onEvent?.("themeChanged", syncTelegramChrome);
} else {
  const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
  const onMediaChange = () => {
    document.documentElement.style.colorScheme = darkQuery.matches ? "dark" : "light";
  };
  onMediaChange();
  darkQuery.addEventListener("change", onMediaChange);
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
const panelTodos = byId<HTMLDivElement>("panel-todos");
const panelStatus = byId<HTMLDivElement>("panel-status");
const todosTabCount = byId<HTMLSpanElement>("todos-tab-count");
const statusTabCount = byId<HTMLSpanElement>("status-tab-count");

const todosLoading = byId<HTMLDivElement>("todos-loading");
const todosSections = byId<HTMLDivElement>("todos-sections");
const doneAccordion = byId<HTMLElement>("done-accordion");
const doneToggle = byId<HTMLButtonElement>("done-toggle");
const doneBody = byId<HTMLDivElement>("done-body");
const doneSummary = byId<HTMLSpanElement>("done-summary");
const doneList = byId<HTMLUListElement>("done-list");

const statusLoading = byId<HTMLDivElement>("status-loading");
const statusContent = byId<HTMLDivElement>("status-content");
const effortPill = byId<HTMLSpanElement>("effort-pill");
const engineGrid = byId<HTMLDivElement>("engine-grid");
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

const tabs: Array<{ id: TabId; button: HTMLButtonElement; panel: HTMLDivElement }> = [
  { id: "todos", button: tabTodos, panel: panelTodos },
  { id: "status", button: tabStatus, panel: panelStatus },
];

let activeTab: TabId = "todos";

function selectTab(nextId: TabId, options: { focus?: boolean; haptic?: boolean } = {}): void {
  const changed = nextId !== activeTab;
  activeTab = nextId;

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
    (activeEntry.button.scrollIntoView as (opts: Record<string, string>) => void)({
      block: "nearest",
      inline: "nearest",
      container: "nearest",
    });
    if (options.focus) activeEntry.button.focus();
  }
  if (changed && options.haptic) {
    tg?.HapticFeedback?.selectionChanged();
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

function appendInlineMarkdown(parent: Node, text: string): void {
  const tokenRegex = /(\*\*[\s\S]+?\*\*|`[^`]+`|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  for (const match of text.matchAll(tokenRegex)) {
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

function formatClock(timestamp: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("it-IT", {
      hour: "2-digit",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(timestamp));
  } catch {
    return "";
  }
}

function formatDateTime(timestamp: number, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("it-IT", {
      weekday: "short",
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toLocaleString("it-IT");
  }
}

function stateBadge(state: string): { label: string; tone: string } {
  switch (state) {
    case "running":
      return { label: "In corso", tone: "accent" };
    case "queued":
      return { label: "In coda", tone: "warn" };
    case "steering":
    case "pending_message":
      return { label: "Aggiornamento", tone: "warn" };
    case "succeeded":
      return { label: "Completato", tone: "ok" };
    case "failed":
      return { label: "Errore", tone: "err" };
    case "interrupted":
      return { label: "Interrotto", tone: "warn" };
    case "cancelled":
      return { label: "Annullato", tone: "" };
    default:
      return { label: state, tone: "" };
  }
}

function connectorBadge(state: ConnectorSummary["state"]): { label: string; tone: string } {
  switch (state) {
    case "connected":
      return { label: "Connesso", tone: "ok" };
    case "pending":
      return { label: "In attesa", tone: "warn" };
    case "disabled":
      return { label: "Spento", tone: "" };
    default:
      return { label: "Da attivare", tone: "" };
  }
}

function createEmptyRow(text: string): HTMLLIElement {
  const li = document.createElement("li");
  const p = document.createElement("p");
  p.className = "empty-row";
  p.textContent = text;
  li.appendChild(p);
  return li;
}

function createStatusRow(title: string, subtitle: string, badge: { label: string; tone: string }): HTMLLIElement {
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
let lastStatusJson = "";
let todoRenderSeq = 0;
const knownTodoKeys = new Set<string>();
const knownDoneKeys = new Set<string>();
const knownActiveRunIds = new Set<number>();
const knownWorkerIds = new Set<number>();

function triggerFlash(element: HTMLElement): void {
  element.classList.remove("live-flash");
  void element.offsetWidth;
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
  const running = elements.flatMap((element) => element.getAnimations());
  if (running.length === 0) {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 420));
    return;
  }
  await Promise.race([
    Promise.allSettled(running.map((animation) => animation.finished)),
    new Promise<void>((resolve) => window.setTimeout(resolve, 600)),
  ]);
}

async function renderTodos(snapshot: HubSnapshot, isLiveUpdate: boolean): Promise<boolean> {
  const todosJson = JSON.stringify(snapshot.todos);
  if (todosJson === lastTodosJson) return false;
  lastTodosJson = todosJson;
  const seq = ++todoRenderSeq;

  const { todos } = snapshot;
  const nextTodoKeys = new Set<string>();
  for (const section of todos.sections) {
    for (const item of section.items) {
      nextTodoKeys.add(`${section.title}\0${item}`);
    }
  }
  const nextDoneKeys = new Set<string>(todos.recentDone);

  if (isLiveUpdate) {
    const exiting: HTMLElement[] = [];
    for (const el of todosSections.querySelectorAll<HTMLLIElement>("li.todo-item[data-todo-key]")) {
      const key = el.dataset["todoKey"] ?? "";
      if (key && !nextTodoKeys.has(key)) {
        const movedToDone = todos.recentDone.some(
          (doneItem) => !knownDoneKeys.has(doneItem) && doneItem.length > 0,
        );
        el.classList.add(movedToDone ? "live-exit-done" : "live-exit");
        exiting.push(el);
      }
    }
    if (exiting.length > 0) {
      pulseHaptic();
      await waitForExitAnimations(exiting);
      if (seq !== todoRenderSeq) return false;
    }
  }

  todosLoading.hidden = true;
  todosSections.hidden = false;

  todosTabCount.textContent = String(todos.openCount);
  todosTabCount.hidden = false;

  let anyNewTodo = false;

  const visibleSections = todos.sections.filter((section) => section.items.length > 0);
  const fragment = document.createDocumentFragment();
  if (visibleSections.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-box";
    empty.textContent = "Nessun to-do aperto";
    fragment.appendChild(empty);
  } else {
    for (const section of visibleSections) {
      const card = document.createElement("section");
      card.className = "card";

      const head = document.createElement("div");
      head.className = "card-head";

      const heading = document.createElement("h2");
      heading.textContent = section.title;

      const count = document.createElement("span");
      count.className = "card-count";
      count.textContent = String(section.items.length);

      head.append(heading, count);
      card.appendChild(head);

      const ul = document.createElement("ul");
      ul.className = "item-list";
      for (const item of section.items) {
        const key = `${section.title}\0${item}`;

        const li = document.createElement("li");
        li.className = "todo-item";
        li.dataset["todoKey"] = key;
        if (isLiveUpdate && !knownTodoKeys.has(key)) {
          li.classList.add("live-new");
          anyNewTodo = true;
        }

        const dot = document.createElement("span");
        dot.className = "dot";
        dot.setAttribute("aria-hidden", "true");

        const body = document.createElement("div");
        body.className = "todo-text";
        body.appendChild(renderRichInline(item));

        li.append(dot, body);
        ul.appendChild(li);
      }
      card.appendChild(ul);
      fragment.appendChild(card);
    }
  }
  todosSections.replaceChildren(fragment);

  knownTodoKeys.clear();
  for (const key of nextTodoKeys) knownTodoKeys.add(key);

  let anyNewDone = false;
  if (todos.recentDone.length > 0) {
    doneAccordion.hidden = false;
    doneSummary.textContent = `Completati di recente (${todos.recentDone.length})`;
    const doneFrag = document.createDocumentFragment();
    for (const item of todos.recentDone) {
      const li = document.createElement("li");
      if (isLiveUpdate && !knownDoneKeys.has(item)) {
        li.classList.add("live-new");
        anyNewDone = true;
      }
      li.appendChild(renderRichInline(item));
      doneFrag.appendChild(li);
    }
    doneList.replaceChildren(doneFrag);
  } else {
    doneAccordion.hidden = true;
    doneList.replaceChildren();
  }

  knownDoneKeys.clear();
  for (const key of nextDoneKeys) knownDoneKeys.add(key);

  if (anyNewDone) {
    triggerFlash(doneToggle);
  }
  if (anyNewTodo && activeTab !== "todos") {
    triggerFlash(todosTabCount);
  }

  return anyNewTodo || anyNewDone;
}

function renderRunItem(run: RunSummary): HTMLLIElement {
  const prefix = run.workerId ? `Worker #${run.workerId}` : run.kind === "telegram" ? "Chat" : "Task";
  const timeText = run.startedAt ? `avviato ${formatClock(run.startedAt)}` : `creato ${formatClock(run.createdAt)}`;
  const subtitle = `${run.activity} (${timeText})`;
  return createStatusRow(`${prefix} #${run.id}`, subtitle, stateBadge(run.state));
}

function renderWorkerItem(worker: WorkerSummary): HTMLLIElement {
  const badge = worker.stopped && worker.state !== "succeeded"
    ? { label: "Fermato", tone: "" }
    : stateBadge(worker.state);
  const parts = [`turni ${worker.turns}/${worker.maxTurns}`];
  if (worker.activity && worker.activity !== worker.state) parts.push(worker.activity);
  return createStatusRow(worker.name, parts.join(" · "), badge);
}

function renderTaskItem(task: TaskSummary): HTMLLIElement {
  const schedule = task.cron ? `${task.cron} (${task.timezone})` : "Una tantum";
  const next = formatDateTime(task.nextRun, task.timezone);
  return createStatusRow(task.name, `Prossimo: ${next} · ${schedule}`, {
    label: task.type,
    tone: "accent",
  });
}

function renderStatus(snapshot: HubSnapshot, isLiveUpdate: boolean): boolean {
  const statusJson = JSON.stringify(snapshot.status);
  if (statusJson === lastStatusJson) return false;
  lastStatusJson = statusJson;

  const { status } = snapshot;
  statusLoading.hidden = true;
  statusContent.hidden = false;

  const activeTotal = status.activeRuns.length;
  if (activeTotal > 0) {
    statusTabCount.textContent = String(activeTotal);
    statusTabCount.hidden = false;
  } else {
    statusTabCount.hidden = true;
  }

  effortPill.textContent = `Effort: ${status.effort}`;

  const connectedCount = status.connectors.filter((item) => item.state === "connected").length;
  const cells = [
    { label: "Provider", value: status.provider },
    { label: "Modello", value: status.model },
    { label: "Connettori", value: `${connectedCount}/${status.connectors.length}` },
  ];
  const gridFrag = document.createDocumentFragment();
  for (const cell of cells) {
    const box = document.createElement("div");
    box.className = "meta-cell";
    const lbl = document.createElement("span");
    lbl.className = "meta-label";
    lbl.textContent = cell.label;
    const val = document.createElement("span");
    val.className = "meta-value";
    val.textContent = cell.value;
    val.title = cell.value;
    box.append(lbl, val);
    gridFrag.appendChild(box);
  }
  engineGrid.replaceChildren(gridFrag);

  let anyNewActive = false;
  const nextRunIds = new Set<number>();
  activeCount.textContent = String(status.activeRuns.length);
  if (status.activeRuns.length === 0) {
    activeList.replaceChildren(createEmptyRow("Nessun lavoro attivo in questo momento"));
  } else {
    const frag = document.createDocumentFragment();
    for (const run of status.activeRuns) {
      nextRunIds.add(run.id);
      const li = renderRunItem(run);
      if (isLiveUpdate && !knownActiveRunIds.has(run.id)) {
        li.classList.add("live-new");
        anyNewActive = true;
      }
      frag.appendChild(li);
    }
    activeList.replaceChildren(frag);
  }
  knownActiveRunIds.clear();
  for (const id of nextRunIds) knownActiveRunIds.add(id);

  const nextWorkerIds = new Set<number>();
  workersCount.textContent = String(status.workers.length);
  if (status.workers.length === 0) {
    workersList.replaceChildren(createEmptyRow("Nessun worker attivo in questo momento"));
  } else {
    const frag = document.createDocumentFragment();
    for (const worker of status.workers) {
      nextWorkerIds.add(worker.id);
      const li = renderWorkerItem(worker);
      if (isLiveUpdate && !knownWorkerIds.has(worker.id)) {
        li.classList.add("live-new");
        anyNewActive = true;
      }
      frag.appendChild(li);
    }
    workersList.replaceChildren(frag);
  }
  knownWorkerIds.clear();
  for (const id of nextWorkerIds) knownWorkerIds.add(id);

  tasksCount.textContent = String(status.tasks.length);
  if (status.tasks.length === 0) {
    tasksList.replaceChildren(createEmptyRow("Nessuno schedule attivo"));
  } else {
    const frag = document.createDocumentFragment();
    for (const task of status.tasks) frag.appendChild(renderTaskItem(task));
    tasksList.replaceChildren(frag);
  }

  connectorsCount.textContent = `${connectedCount}/${status.connectors.length}`;
  if (status.connectors.length === 0) {
    connectorsList.replaceChildren(createEmptyRow("Nessun connettore configurato"));
  } else {
    const frag = document.createDocumentFragment();
    for (const connector of status.connectors) {
      frag.appendChild(
        createStatusRow(connector.name, connector.detail, connectorBadge(connector.state)),
      );
    }
    connectorsList.replaceChildren(frag);
  }

  if (status.recentRuns.length > 0) {
    recentAccordion.hidden = false;
    recentSummary.textContent = `Ultimi turni (${status.recentRuns.length})`;
    const frag = document.createDocumentFragment();
    for (const run of status.recentRuns) {
      const li = document.createElement("li");
      const badge = stateBadge(run.state);
      const kindLabel = run.workerId ? `Worker #${run.workerId}` : run.kind === "telegram" ? "Chat" : "Task";
      li.textContent = `#${run.id} (${kindLabel}) · ${badge.label} · ${formatClock(run.createdAt)}`;
      frag.appendChild(li);
    }
    recentList.replaceChildren(frag);
  } else {
    recentAccordion.hidden = true;
    recentList.replaceChildren();
  }

  if (anyNewActive && activeTab !== "status") {
    triggerFlash(statusTabCount);
  }

  return anyNewActive;
}

function renderSnapshot(snapshot: HubSnapshot): void {
  showBanner(null);
  const isLiveUpdate = hasRendered;
  hasRendered = true;
  const statusChanged = renderStatus(snapshot, isLiveUpdate);
  void renderTodos(snapshot, isLiveUpdate).then((todosChanged) => {
    if (isLiveUpdate && (todosChanged || statusChanged)) {
      pulseHaptic();
    }
  });
  const parts: string[] = [];
  const syncedClock = formatClock(snapshot.generatedAt);
  if (syncedClock) parts.push(`sync ${syncedClock}`);
  if (snapshot.todos.lastUpdated) parts.push(`To-Do ${snapshot.todos.lastUpdated}`);
  footerMeta.textContent = parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
}

let streamAbort: AbortController | null = null;
let reconnectTimer: number | null = null;
let reconnectDelayMs = 1000;

function stopStream(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (streamAbort) {
    streamAbort.abort();
    streamAbort = null;
  }
}

function scheduleReconnect(): void {
  if (document.visibilityState === "hidden") return;
  if (reconnectTimer !== null) return;
  setConnectionState("connecting", "Riconnessione...");
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    void connectStream();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 10_000);
}

async function connectStream(): Promise<void> {
  stopStream();
  const initData = tg?.initData ?? "";
  if (!initData) {
    setConnectionState("error", "Non autorizzato");
    todosLoading.hidden = true;
    statusLoading.hidden = true;
    showBanner("Apri Rachel Hub direttamente dalla chat Telegram di Rachel.");
    return;
  }

  setConnectionState("connecting", "Connessione...");
  const controller = new AbortController();
  streamAbort = controller;

  try {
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
      setConnectionState("error", "Accesso negato");
      todosLoading.hidden = true;
      statusLoading.hidden = true;
      showBanner("Sessione Telegram non valida o scaduta. Riapri Rachel Hub dalla chat.");
      return;
    }

    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }

    reconnectDelayMs = 1000;
    setConnectionState("live", "Live");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const rawBlock = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf("\n\n");

        let eventName = "message";
        const dataLines: string[] = [];
        for (const line of rawBlock.split(/\r?\n/)) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (eventName === "hub" && dataLines.length > 0) {
          const parsed = JSON.parse(dataLines.join("\n")) as HubSnapshot;
          renderSnapshot(parsed);
        }
      }
    }

    if (!controller.signal.aborted) {
      scheduleReconnect();
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    if (error instanceof Error) {
      setConnectionState("connecting", "Offline");
    }
    scheduleReconnect();
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    reconnectDelayMs = 1000;
    void connectStream();
  } else {
    stopStream();
  }
});

window.addEventListener("online", () => {
  reconnectDelayMs = 1000;
  void connectStream();
});

window.addEventListener("pagehide", stopStream);

void connectStream();
