import type { CanvasPayload, CanvasSummary, HubSnapshot } from "../types.ts";
import {
  readCachedCanvas,
  removeCachedCanvas,
  type StorageLike,
  writeCachedCanvas,
} from "./cache.ts";
import { byId, triggerFlash } from "./dom.ts";
import type { ThemeMode } from "./theme.ts";

export interface CanvasControllerOptions {
  tabButton: HTMLButtonElement;
  tabDot: HTMLSpanElement;
  isActive: () => boolean;
  getTheme: () => ThemeMode;
  getInitData: () => string;
  onOpenExternalLink: (url: string) => void;
}

export interface CanvasRenderOptions {
  fromCache?: boolean;
}

export interface CanvasController {
  render(
    snapshot: HubSnapshot,
    isLiveUpdate: boolean,
    renderOptions?: CanvasRenderOptions,
  ): Promise<boolean>;
  onTabActivated(): void;
  syncTheme(): void;
  hideLoader(): void;
  clearCache(): void;
}

const CANVAS_CSP_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:;">`;
const CANVAS_HEIGHT_MSG_TYPE = "rachel-canvas-height";
const CANVAS_MEASURE_MSG_TYPE = "rachel-canvas-measure";
const CANVAS_OPEN_LINK_MSG_TYPE = "rachel-canvas-open-link";
const SEEN_CANVAS_REV_KEY = "rachel-hub:seen-canvas-rev";
const CANVAS_HEIGHT_SCRIPT = `<script>(()=>{let l=0;const p=()=>{const d=document.documentElement,b=document.body;if(!d||!b||d.clientWidth===0)return;const h=Math.ceil(Math.max(d.offsetHeight,b.offsetHeight,b.scrollHeight));if(h>0&&h!==l){l=h;parent.postMessage({type:"${CANVAS_HEIGHT_MSG_TYPE}",height:h},"*");}};const s=()=>requestAnimationFrame(p);window.addEventListener("load",s);window.addEventListener("resize",s);window.addEventListener("message",(e)=>{if(e.data&&e.data.type==="${CANVAS_MEASURE_MSG_TYPE}"){l=0;s();}});document.addEventListener("click",(e)=>{const t=e.target;const a=t&&t.closest?t.closest("a[href]"):null;if(!a)return;const u=a.getAttribute("href")||"";if(/^https?:\\/\\//i.test(u)){e.preventDefault();parent.postMessage({type:"${CANVAS_OPEN_LINK_MSG_TYPE}",url:u},"*");}});const b=()=>typeof ResizeObserver==="function"&&document.body&&(() =>{const r=new ResizeObserver(s);r.observe(document.documentElement);r.observe(document.body);})();if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",()=>{b();s();},{once:true});}else{b();s();}})();</script>`;
const HTML_OPEN_TAG_RE = /<html\b([^>]*)>/i;
const HEAD_OPEN_TAG_RE = /<head\b[^>]*>/i;
const BODY_CLOSE_TAG_RE = /<\/body>/i;
const HTML_CLOSE_TAG_RE = /<\/html>/i;
const DATA_THEME_ATTR_RE = /\sdata-theme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const SAFE_EXTERNAL_URL_RE = /^https?:\/\//i;

function getStorage(): StorageLike | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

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
    /* Ignore restricted WebView storage contexts. */
  }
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
  const headInjection = `${CANVAS_CSP_META}<meta name="color-scheme" content="${theme}"><style>:root{color-scheme:${theme};}html,body{height:auto;min-height:0;overflow:hidden;touch-action:pan-y;overscroll-behavior:none;}</style>`;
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

export function createCanvasController(options: CanvasControllerOptions): CanvasController {
  const canvasLoading = byId<HTMLDivElement>("canvas-loading");
  const canvasEmpty = byId<HTMLElement>("canvas-empty");
  const canvasFrame = byId<HTMLIFrameElement>("canvas-frame");

  let latestRevision: string | null = null;
  let loadedRevision: string | null = null;
  let loadingRevision: string | null = null;
  let loadedHtml: string | null = null;
  let seenRevision: string | null = readSeenCanvasRevision();
  let fetchSeq = 0;

  function markCanvasSeen(): void {
    if (!latestRevision || seenRevision === latestRevision) return;
    seenRevision = latestRevision;
    writeSeenCanvasRevision(latestRevision);
  }

  function syncUnreadDot(): void {
    if (options.isActive()) markCanvasSeen();
    options.tabDot.hidden = latestRevision === null || latestRevision === seenRevision;
  }

  function requestMeasure(): void {
    if (loadedHtml === null) return;
    window.requestAnimationFrame(() => {
      canvasFrame.contentWindow?.postMessage({ type: CANVAS_MEASURE_MSG_TYPE }, "*");
    });
  }

  window.addEventListener("message", (event) => {
    if (event.source !== canvasFrame.contentWindow || event.origin !== "null") return;
    const payload = event.data as { type?: unknown; height?: unknown; url?: unknown } | null;
    if (!payload || typeof payload !== "object") return;
    if (payload.type === CANVAS_OPEN_LINK_MSG_TYPE) {
      if (typeof payload.url === "string" && SAFE_EXTERNAL_URL_RE.test(payload.url)) {
        options.onOpenExternalLink(payload.url);
      }
      return;
    }
    if (payload.type !== CANVAS_HEIGHT_MSG_TYPE) return;
    if (typeof payload.height !== "number" || !Number.isFinite(payload.height)) return;
    const clamped = Math.max(320, Math.min(20_000, Math.ceil(payload.height)));
    canvasFrame.style.blockSize = `${clamped}px`;
  });

  function mountCanvas(canvasSummary: CanvasSummary, html: string): void {
    latestRevision = canvasSummary.revision;
    loadedRevision = canvasSummary.revision;
    loadedHtml = html;
    syncUnreadDot();
    canvasEmpty.hidden = true;
    canvasFrame.hidden = false;
    canvasFrame.title = canvasSummary.title || "Rachel Canvas";
    canvasFrame.srcdoc = buildCanvasSrcdoc(html, options.getTheme());
    if (options.isActive()) requestMeasure();
  }

  function clearStage(): boolean {
    const hadCanvas = loadedRevision !== null || latestRevision !== null;
    fetchSeq += 1;
    latestRevision = null;
    loadedRevision = null;
    loadingRevision = null;
    loadedHtml = null;
    syncUnreadDot();
    canvasFrame.hidden = true;
    canvasEmpty.hidden = false;
    canvasFrame.removeAttribute("srcdoc");
    canvasFrame.style.removeProperty("block-size");
    return hadCanvas;
  }

  async function fetchAndRender(expectedRevision: string, isLiveUpdate: boolean): Promise<boolean> {
    const initData = options.getInitData();
    if (!initData) return false;
    const seq = ++fetchSeq;
    loadingRevision = expectedRevision;

    try {
      const response = await fetch("/api/canvas", {
        method: "GET",
        headers: { "X-Telegram-Init-Data": initData },
        cache: "no-store",
      });
      if (seq !== fetchSeq) return false;
      if (response.status === 401 || response.status === 403) {
        removeCachedCanvas(getStorage());
        return false;
      }
      if (!response.ok) return false;
      const payload = (await response.json()) as CanvasPayload;
      if (seq !== fetchSeq) return false;
      if (!(payload.canvas && payload.html !== null)) {
        removeCachedCanvas(getStorage());
        return clearStage();
      }
      writeCachedCanvas(getStorage(), payload.canvas, payload.html);
      mountCanvas(payload.canvas, payload.html);
      if (isLiveUpdate && !options.isActive()) {
        triggerFlash(options.tabButton);
      }
      return true;
    } catch {
      return false;
    } finally {
      if (seq === fetchSeq) loadingRevision = null;
    }
  }

  async function render(
    snapshot: HubSnapshot,
    isLiveUpdate: boolean,
    renderOptions: CanvasRenderOptions = {},
  ): Promise<boolean> {
    const fromCache = renderOptions.fromCache === true;
    canvasLoading.hidden = true;
    if (!snapshot.canvas) {
      if (!fromCache) removeCachedCanvas(getStorage());
      const cleared = clearStage();
      if (isLiveUpdate && cleared && !options.isActive()) {
        triggerFlash(options.tabButton);
      }
      return cleared;
    }

    latestRevision = snapshot.canvas.revision;
    syncUnreadDot();
    canvasEmpty.hidden = true;
    canvasFrame.hidden = false;
    canvasFrame.title = snapshot.canvas.title || "Rachel Canvas";

    if (snapshot.canvas.revision === loadedRevision) return false;

    const cached = readCachedCanvas(getStorage());
    if (cached?.canvas.revision === snapshot.canvas.revision) {
      fetchSeq += 1;
      loadingRevision = null;
      mountCanvas(snapshot.canvas, cached.html);
      if (isLiveUpdate && !options.isActive()) {
        triggerFlash(options.tabButton);
      }
      return isLiveUpdate;
    }

    if (snapshot.canvas.revision === loadingRevision) return false;
    return await fetchAndRender(snapshot.canvas.revision, isLiveUpdate);
  }

  return {
    render,
    onTabActivated: () => {
      syncUnreadDot();
      requestMeasure();
    },
    syncTheme: () => {
      if (loadedHtml === null) return;
      canvasFrame.srcdoc = buildCanvasSrcdoc(loadedHtml, options.getTheme());
    },
    hideLoader: () => {
      canvasLoading.hidden = true;
    },
    clearCache: () => {
      removeCachedCanvas(getStorage());
    },
  };
}
