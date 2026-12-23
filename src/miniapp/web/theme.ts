export type ThemeMode = "light" | "dark";

interface TelegramWebApp {
  initData?: string;
  colorScheme?: ThemeMode;
  ready(): void;
  expand(): void;
  disableVerticalSwipes?(): void;
  openLink?(url: string, options?: { try_instant_view?: boolean }): void;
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

const DOUBLE_TAP_WINDOW_MS = 320;
const INTERACTIVE_TAP_SELECTOR =
  "button, a, input, textarea, select, [role='tab'], .todo-text, #done-list, iframe";
const THEME_CANVAS_HEX: Record<ThemeMode, string> = {
  dark: "#08090c",
  light: "#f4f6fa",
};

const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

function getWebApp(): TelegramWebApp | undefined {
  return window.Telegram?.WebApp;
}

export function getTelegramInitData(): string {
  return getWebApp()?.initData ?? "";
}

export function getCurrentTheme(): ThemeMode {
  const scheme = getWebApp()?.colorScheme;
  if (scheme === "dark" || scheme === "light") return scheme;
  return darkMediaQuery.matches ? "dark" : "light";
}

export function hapticSelection(): void {
  getWebApp()?.HapticFeedback?.selectionChanged();
}

export function hapticSuccess(): void {
  const haptic = getWebApp()?.HapticFeedback;
  if (haptic?.notificationOccurred) {
    haptic.notificationOccurred("success");
  } else {
    haptic?.selectionChanged();
  }
}

export function lockNativeViewportZoom(): void {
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
      if (now - lastTouchEnd <= DOUBLE_TAP_WINDOW_MS) {
        const target = event.target as HTMLElement | null;
        if (!target?.closest(INTERACTIVE_TAP_SELECTOR)) {
          event.preventDefault();
        }
      }
      lastTouchEnd = now;
    },
    { passive: false },
  );
}

function applyDocumentTheme(theme: ThemeMode): void {
  document.documentElement.style.colorScheme = theme;
  document.documentElement.dataset["theme"] = theme;
}

function applyTelegramChrome(tg: TelegramWebApp, onThemeChange: (theme: ThemeMode) => void): void {
  const theme = getCurrentTheme();
  applyDocumentTheme(theme);
  const chromeHex = THEME_CANVAS_HEX[theme];
  try {
    tg.setBackgroundColor?.(chromeHex);
  } catch {
    /* Unsupported Telegram client version. */
  }
  try {
    tg.setHeaderColor?.(chromeHex);
  } catch {
    /* Unsupported Telegram client version. */
  }
  try {
    tg.setBottomBarColor?.(chromeHex);
  } catch {
    /* Unsupported Telegram client version. */
  }
  onThemeChange(theme);
}

export function openExternalLink(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return;
  const tg = getWebApp();
  if (tg?.openLink) {
    try {
      tg.openLink(parsed.href);
      return;
    } catch {
      /* Fallback to browser window.open on unsupported Telegram clients. */
    }
  }
  window.open(parsed.href, "_blank", "noopener,noreferrer");
}

export function initTheme(onThemeChange: (theme: ThemeMode) => void): void {
  const tg = getWebApp();
  if (tg) {
    tg.ready();
    tg.expand();
    try {
      tg.disableVerticalSwipes?.();
    } catch {
      /* Unsupported Telegram client version. */
    }
    const sync = () => applyTelegramChrome(tg, onThemeChange);
    sync();
    tg.onEvent?.("themeChanged", sync);
    return;
  }

  const syncMedia = () => {
    const theme: ThemeMode = darkMediaQuery.matches ? "dark" : "light";
    applyDocumentTheme(theme);
    onThemeChange(theme);
  };
  syncMedia();
  darkMediaQuery.addEventListener("change", syncMedia);
}
