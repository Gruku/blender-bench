// User intent: the embeddable vote booth (/embed/vote) is configured by plain URL query parameters and talks to its
// host page through one documented postMessage. This file is the single, dependency-free home of both contracts
// (parsing, validation, message shape, framing headers) so the page, the vote API, the helper page and the tests agree.

export const EMBED_HEIGHT_MESSAGE = "blenderbench:embed:height";
export const EMBED_REQUEST_HEIGHT_MESSAGE = "blenderbench:embed:request-height";

export type EmbedTheme = "dark" | "light";
export type EmbedParams = {
  /** Pin the booth to one task id (validated against the real task list by the page), else null = all tasks. */
  task: string | null;
  theme: EmbedTheme;
  /** Compact: drops the optional dimension chips and the keyboard hint row. */
  compact: boolean;
  /** Orbit/animation videos start on their own only when asked for; off by default. */
  autoplay: boolean;
  /** Echoed back in every height message so a host with several embeds can tell them apart. */
  id: string | null;
};

type Query = Record<string, string | string[] | undefined> | URLSearchParams;

function first(q: Query, key: string): string | undefined {
  if (q instanceof URLSearchParams) return q.get(key) ?? undefined;
  const v = q[key];
  return Array.isArray(v) ? v[0] : v;
}

const flag = (v: string | undefined) => v === "1" || v === "true";

/** Parse /embed/vote query parameters. Never throws; anything unrecognised falls back to its default. */
export function parseEmbedParams(q: Query): EmbedParams {
  const task = first(q, "task")?.trim();
  const id = first(q, "id")?.trim();
  return {
    task: task && /^[A-Za-z0-9._~-]{1,80}$/.test(task) ? task : null,
    theme: first(q, "theme") === "light" ? "light" : "dark",
    compact: flag(first(q, "compact")),
    autoplay: flag(first(q, "autoplay")),
    id: id && /^[A-Za-z0-9_-]{1,40}$/.test(id) ? id : null,
  };
}

/** The query string for a set of params, defaults omitted (used by the snippet builder). */
export function embedQuery(p: Partial<EmbedParams>): string {
  const sp = new URLSearchParams();
  if (p.task) sp.set("task", p.task);
  if (p.theme === "light") sp.set("theme", "light");
  if (p.compact) sp.set("compact", "1");
  if (p.autoplay) sp.set("autoplay", "1");
  if (p.id) sp.set("id", p.id);
  const s = sp.toString();
  return s ? `?${s}` : "";
}

export type SnippetOptions = {
  origin: string;
  params: Partial<EmbedParams>;
  /** Include the script that resizes the iframe from the widget's height messages. */
  autoResize: boolean;
  /** Initial (or, without autoResize, fixed) iframe height in px. */
  height: number;
  /** CSS max-width for the frame, e.g. "1200px"; empty = none. */
  maxWidth: string;
};

/** The copy-paste HTML for a host page. Auto-resize needs an id so the host can match the message to its iframe. */
export function embedSnippet(o: SnippetOptions): string {
  const origin = o.origin.replace(/\/$/, "");
  const frameId = "blenderbench-vote";
  const params = { ...o.params, id: o.autoResize ? (o.params.id ?? "bb1") : undefined };
  const maxWidth = /^[0-9.]+(px|%|rem|em|vw)$/.test(o.maxWidth) ? `max-width:${o.maxWidth};` : "";
  const iframe = [
    "<iframe",
    `  id="${frameId}"`,
    `  src="${origin}/embed/vote${embedQuery(params).replace(/&/g, "&amp;")}"`,
    '  title="Blender-Bench blind vote: pick the better Blender render"',
    '  width="100%"',
    `  height="${Math.round(o.height)}"`,
    '  loading="lazy"',
    '  allow="fullscreen"',
    `  style="border:0;display:block;width:100%;${maxWidth}"`,
    "></iframe>",
  ].join("\n");
  if (!o.autoResize) return iframe;
  const script = [
    "<script>",
    '  window.addEventListener("message", function (e) {',
    `    if (e.origin !== "${origin}") return;`,
    "    var d = e.data;",
    `    if (!d || d.type !== "${EMBED_HEIGHT_MESSAGE}" || d.id !== "${params.id}") return;`,
    `    document.getElementById("${frameId}").style.height = d.height + "px";`,
    "  });",
    "</script>",
  ].join("\n");
  return `${iframe}\n${script}`;
}

export type EmbedHeightMessage = { type: typeof EMBED_HEIGHT_MESSAGE; height: number; id: string | null };

export function heightMessage(height: number, id: string | null): EmbedHeightMessage {
  return { type: EMBED_HEIGHT_MESSAGE, height: Math.max(0, Math.ceil(height)), id };
}

/** Hostname only (lowercase), or undefined when the value is not a usable http(s) URL/origin/host. */
export function embedHostFrom(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  if (!v || v.length > 300) return undefined;
  let host: string | undefined;
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(v) ? v : `https://${v}`).hostname;
  } catch {
    return undefined;
  }
  return sanitizeEmbedHost(host);
}

/** Server-side gate for a client-supplied host before it reaches the vote log. */
export function sanitizeEmbedHost(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const h = value.trim().toLowerCase();
  return /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(h) ? h : undefined;
}

const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isSessionId = (v: unknown): v is string => typeof v === "string" && SESSION_RE.test(v);

// ---- framing headers (used by middleware.ts) ----

/** True for the framable widget routes (/embed/vote, ...). The /embed helper page itself keeps normal protection. */
export function isEmbedWidgetPath(pathname: string): boolean {
  return pathname.startsWith("/embed/") && pathname.length > "/embed/".length;
}

const ANCESTOR_RE =
  /^(?:'self'|'none'|\*|[a-z][a-z0-9+.-]*:|(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*\.)?[a-z0-9.-]+(?::(?:\d{1,5}|\*))?)$/i;

/**
 * CSP frame-ancestors source list from BENCH_EMBED_ANCESTORS (space or comma separated; default "*").
 * Invalid tokens are dropped so the value can never inject another directive or header; if the operator set
 * something but nothing valid survives, the embed fails closed ('none') rather than open.
 */
export function embedAncestors(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") return "*";
  const ok = raw.split(/[\s,]+/).filter((t) => t && ANCESTOR_RE.test(t));
  return ok.length ? ok.join(" ") : "'none'";
}

/** Framing headers for a path: the widget is framable by BENCH_EMBED_ANCESTORS, everything else only by itself. */
export function framingHeaders(pathname: string, ancestorsEnv: string | undefined): Record<string, string> {
  if (isEmbedWidgetPath(pathname)) {
    // No X-Frame-Options here on purpose: it cannot express an allow-list and would override frame-ancestors in old browsers.
    return { "Content-Security-Policy": `frame-ancestors ${embedAncestors(ancestorsEnv)}` };
  }
  return { "X-Frame-Options": "SAMEORIGIN", "Content-Security-Policy": "frame-ancestors 'self'" };
}
