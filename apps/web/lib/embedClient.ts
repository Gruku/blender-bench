// User intent: browser-side half of the embed contract: which site embeds us (for the vote log), a voter id that
// survives blocked third-party cookies, and the height message that lets the host page auto-size the iframe.
import { EMBED_REQUEST_HEIGHT_MESSAGE, embedHostFrom, heightMessage } from "./embed";

/** Host of the page that embeds us: topmost ancestor origin where the browser offers it (Chrome/Safari), else the referrer. */
export function embedReferrerHost(win: Window = window): string | undefined {
  try {
    const anc = (win.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
    if (anc && anc.length > 0) {
      const top = embedHostFrom(anc[anc.length - 1]);
      if (top) return top;
    }
  } catch {
    /* ancestorOrigins can throw in sandboxed frames */
  }
  return embedHostFrom(win.document.referrer);
}

const SESSION_KEY = "blender-bench:embed-session";
let memorySession: string | null = null;

function newId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID();
  const h = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");
  return `${h(8)}-${h(4)}-4${h(3)}-a${h(3)}-${h(12)}`;
}

/**
 * A voter id kept in (partitioned) localStorage, sent with each embed vote. The server prefers its own cookie and
 * uses this only when the cookie did not come back, so voters keep one session even where third-party cookies are
 * blocked. Falls back to one id per page load when storage is unavailable too.
 */
export function embedSessionHint(storage?: Storage | null): string {
  try {
    const s = storage ?? window.localStorage;
    const existing = s.getItem(SESSION_KEY);
    if (existing) return existing;
    const id = newId();
    s.setItem(SESSION_KEY, id);
    return id;
  } catch {
    return (memorySession ??= newId());
  }
}

type ROConstructor = new (cb: () => void) => { observe(el: Element): void; disconnect(): void };

/**
 * Posts {type, height, id} to the parent whenever the content height changes, and again on request.
 * Measures the root element (never documentElement.scrollHeight, which cannot shrink below the iframe's height).
 */
export function startHeightReporter(
  root: HTMLElement,
  id: string | null,
  win: Window = window,
  RO: ROConstructor | undefined = (globalThis as { ResizeObserver?: ROConstructor }).ResizeObserver,
): () => void {
  if (!win.parent || win.parent === win) return () => {};
  let last = -1;
  let raf = 0;
  const post = (force = false) => {
    const h = Math.ceil(root.getBoundingClientRect().height);
    if (!force && h === last) return;
    last = h;
    win.parent.postMessage(heightMessage(h, id), "*");
  };
  const schedule = () => {
    if (raf) return;
    raf = win.requestAnimationFrame(() => {
      raf = 0;
      post();
    });
  };
  const ro = RO ? new RO(schedule) : null;
  ro?.observe(root);
  win.addEventListener("resize", schedule);
  const onMessage = (e: MessageEvent) => {
    if (e.source === win.parent && (e.data as { type?: unknown } | null)?.type === EMBED_REQUEST_HEIGHT_MESSAGE) post(true);
  };
  win.addEventListener("message", onMessage);
  post(true);
  return () => {
    ro?.disconnect();
    win.removeEventListener("resize", schedule);
    win.removeEventListener("message", onMessage);
    if (raf) win.cancelAnimationFrame(raf);
  };
}
