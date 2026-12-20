const INLINE_MD_TOKEN_RE = /(\*\*[\s\S]+?\*\*|`[^`]+`|\*[^*\n]+\*)/g;
const TRAILING_DOT_ZERO_RE = /\.0$/;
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

export function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

export function bindDisclosure(
  button: HTMLButtonElement,
  body: HTMLDivElement,
  onToggle: () => void,
): void {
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
    onToggle();
  });
  body.addEventListener("beforematch", () => setOpen(true));
}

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
      parent.appendChild(el("code", undefined, token.slice(1, -1)));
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

export function renderRichInline(text: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  appendInlineMarkdown(fragment, text);
  return fragment;
}

export function formatClock(timestamp: number, timeZone = ROME_TZ): string {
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

export function formatDateTime(timestamp: number, timeZone = ROME_TZ): string {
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

export function formatQuotaReset(timestamp: number | null): string {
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

export function formatCompactLeft(remaining: number, limit: number): string {
  if (limit <= 0) return "Credits";
  if (remaining >= 1_000) {
    const compact = (remaining / 1_000).toFixed(1).replace(TRAILING_DOT_ZERO_RE, "");
    return `${compact}k left`;
  }
  return `${Math.max(0, Math.round(remaining))} left`;
}

export function forceReflow(element: HTMLElement): number {
  return element.offsetHeight;
}

export function triggerFlash(element: HTMLElement): void {
  element.classList.remove("live-flash");
  forceReflow(element);
  element.classList.add("live-flash");
  element.addEventListener("animationend", () => element.classList.remove("live-flash"), {
    once: true,
  });
}

export function syncCountLabel(
  element: HTMLSpanElement,
  nextText: string,
  isLiveUpdate: boolean,
): void {
  const prev = element.textContent;
  element.textContent = nextText;
  if (isLiveUpdate && prev !== nextText) triggerFlash(element);
}

export async function waitForExitAnimations(elements: HTMLElement[]): Promise<void> {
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

export function cancelRevivedClosings(
  elements: HTMLElement[],
  nextKeys: Set<string>,
  dataKey: string,
): void {
  for (const element of elements) {
    const key = element.dataset[dataKey] ?? "";
    if (element.dataset["closing"] === "1" && nextKeys.has(key)) {
      element.removeAttribute("data-closing");
      element.classList.remove("live-exit", "live-exit-done");
    }
  }
}

export function sweepStaleLiveElements(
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
