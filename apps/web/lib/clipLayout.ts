/**
 * Pure geometry + naming helpers for the shareable comparison clip
 * (web-launch-022). No three / no DOM, so the layout math, filename builder and
 * task-intersection list unit-test in node.
 *
 * The clip is a 9:16 vertical frame styled as a recording of the voting booth:
 * the site masthead on top, then the booth's `.bl-frame` window (purple-grey
 * bevel → `.bl-title` bar → grey `.bl-app` window with a `.bl-hdr` strip)
 * wrapping two stacked model panels — each a `.rw-title`-style viewport header,
 * a row of sunken `.bl-num` stat chips, and the rotating 3D viewport with a
 * hero-render "Render Window" inset — and a watermark strip at the bottom.
 *
 * web-launch-061 adds a 16:9 landscape 4-up variant (2x2 grid, optional reference
 * column on the left of the app window) for Reddit posts; the same chrome, the
 * same per-panel layout, chosen by panel count.
 */

export type Rect = { x: number; y: number; w: number; h: number };

export type PanelLayout = {
  /** Grey `.rw-title` viewport-header strip ("3D Viewport — <model>"). */
  header: Rect;
  /** Row of sunken `.bl-num` stat chips under the header. */
  chips: Rect;
  /** The 3D viewport interior (the rotating scene fills this). */
  viewport: Rect;
  /** Hero-render "Render Window" inset, top-right inside the viewport. */
  inset: Rect;
};

export type ClipLayout = {
  w: number;
  h: number;
  /** Black site masthead band (BLENDER-BENCH wordmark + tagline). */
  header: Rect;
  /** Purple-grey `.bl-frame` outer window. */
  frame: Rect;
  /** `.bl-title` bar inside the frame (lamp + caption). */
  title: Rect;
  /** Grey `.bl-app` window below the title. */
  app: Rect;
  /** `.bl-hdr` strip at the top of the app window. */
  appHdr: Rect;
  /**
   * The task's reference image area (concept art the model was given); null when
   * the clip carries no reference. A band between the app header and the panels
   * in the 2-up layout, a full-height column left of the grid in the 4-up one
   * (see `kind`).
   */
  reference: Rect | null;
  /**
   * The 5-up layout's sixth cell (bottom-right): the reference image + brief when
   * the task has a reference, else a plain brief card. Null in the other layouts.
   */
  card: Rect | null;
  /** "stack2": two stacked panels (vertical). "grid3": 2x2 with a card cell. "grid4": 2x2 (landscape). "grid5": 3x2 with a card cell. */
  kind: "stack2" | "grid3" | "grid4" | "grid5";
  /** Two panels (stack2), three (grid3), four (grid4) or five (grid5), row-major. */
  panels: PanelLayout[];
  /** Bottom watermark strip. */
  watermark: Rect;
};

export type LayoutOptions = { reference?: boolean; panels?: 2 | 3 | 4 | 5 };

/** Vertical 9:16 canvas the clip composes into (WebM and full-res GIF). */
export const CLIP_W = 1080;
export const CLIP_H = 1920;
/** Landscape 16:9 canvas of the 4-up clip. */
export const FOURWAY_W = 1920;
export const FOURWAY_H = 1080;

const HEADER_H = 176;
const FOURWAY_HEADER_H = 96;
const WATERMARK_H = 56;
const FOURWAY_WATERMARK_H = 44;
const FOURWAY_FRAME_MARGIN = 12;
const FOURWAY_REF_W = 400; // reference column width incl. its title bar
const FRAME_MARGIN = 16; // gap from side edges and header/watermark
const FRAME_INNER = 5; // 2px bevel + 3px .bl-frame padding
const TITLE_H = 32;
const APP_BORDER = 1;
const APP_HDR_H = 28;
const PANEL_SEAM = 3; // grey gutter between the two stacked panels
const PANEL_HDR_H = 52; // model name + effort tag, readable on a phone
const FOURWAY_PANEL_HDR_H = 44;
const CHIPS_H = 42;
const INSET_MARGIN = 12;
const INSET_W_RATIO = 0.3;
const INSET_TITLE_H = 20;
const INSET_BODY_ASPECT = 0.64; // body h / inset w
const REFERENCE_H = 360; // band incl. its title bar; leaves each viewport ~2:1


/**
 * Compute every rect of the clip for a `w`×`h` canvas (defaults to the 1080×1920
 * vertical frame). Deterministic and side-effect free — the exporter draws to
 * these rects and the tests assert they nest and don't overlap.
 */
export function computeLayout(w?: number, h?: number, opts: LayoutOptions = {}): ClipLayout {
  const five = opts.panels === 5;
  const three = opts.panels === 3;
  // "landscape grid": shared chrome of the 3-, 4- and 5-up.
  const four = opts.panels === 4 || five || three;
  // 3-up and 5-up give their last grid cell to the reference/brief card.
  const carded = five || three;
  w ??= four ? FOURWAY_W : CLIP_W;
  h ??= four ? FOURWAY_H : CLIP_H;
  const HEADER_H_ = four ? FOURWAY_HEADER_H : HEADER_H;
  const WATERMARK_H_ = four ? FOURWAY_WATERMARK_H : WATERMARK_H;
  const FRAME_MARGIN_ = four ? FOURWAY_FRAME_MARGIN : FRAME_MARGIN;
  const header: Rect = { x: 0, y: 0, w, h: HEADER_H_ };
  const watermark: Rect = { x: 0, y: h - WATERMARK_H_, w, h: WATERMARK_H_ };

  const frame: Rect = {
    x: FRAME_MARGIN_,
    y: HEADER_H_ + FRAME_MARGIN_,
    w: w - 2 * FRAME_MARGIN_,
    h: h - WATERMARK_H_ - FRAME_MARGIN_ - (HEADER_H_ + FRAME_MARGIN_),
  };

  const ix = frame.x + FRAME_INNER;
  const iy = frame.y + FRAME_INNER;
  const iw = frame.w - 2 * FRAME_INNER;
  const ih = frame.h - 2 * FRAME_INNER;

  const title: Rect = { x: ix, y: iy, w: iw, h: TITLE_H };
  const app: Rect = { x: ix, y: iy + TITLE_H, w: iw, h: ih - TITLE_H };

  const ax = app.x + APP_BORDER;
  const ay = app.y + APP_BORDER;
  const aw = app.w - 2 * APP_BORDER;
  const ah = app.h - 2 * APP_BORDER;
  const appHdr: Rect = { x: ax, y: ay, w: aw, h: APP_HDR_H };

  // 2-up: an optional reference band, then two stacked full-width panels.
  // 4-up: an optional reference column, then a 2x2 grid in the remaining width.
  const refH = opts.reference && !four ? REFERENCE_H : 0;
  // 5-up: a 3x2 grid whose sixth cell (bottom-right) is the reference/brief card.
  const refW = opts.reference && four && !carded ? FOURWAY_REF_W : 0;
  const cols = five ? 3 : 2;
  const panelsTop = ay + APP_HDR_H + refH;
  const panelsH = ah - APP_HDR_H - refH;
  const panelH = Math.floor((panelsH - PANEL_SEAM) / 2);
  const gridX = ax + (refW ? refW + PANEL_SEAM : 0);
  const gridW = aw - (refW ? refW + PANEL_SEAM : 0);
  const panelW = four ? Math.floor((gridW - (cols - 1) * PANEL_SEAM) / cols) : aw;
  const card: Rect | null = carded
    ? { x: gridX + (cols - 1) * (panelW + PANEL_SEAM), y: panelsTop + panelH + PANEL_SEAM, w: panelW, h: panelH }
    : null;
  const reference: Rect | null = !opts.reference
    ? null
    : carded
      ? card
      : four
        ? { x: ax, y: ay + APP_HDR_H, w: refW, h: ah - APP_HDR_H }
        : { x: ax, y: ay + APP_HDR_H, w: aw, h: refH - PANEL_SEAM };

  const panels = (five ? [0, 1, 2, 3, 4] : three ? [0, 1, 2] : four ? [0, 1, 2, 3] : [0, 1]).map((i): PanelLayout => {
    const col = four ? i % cols : 0;
    const row = four ? Math.floor(i / cols) : i;
    const px = four ? gridX + col * (panelW + PANEL_SEAM) : ax;
    const py = panelsTop + row * (panelH + PANEL_SEAM);
    const hdrH = four ? FOURWAY_PANEL_HDR_H : PANEL_HDR_H;
    const pHeader: Rect = { x: px, y: py, w: panelW, h: hdrH };
    // 4-up: no separate chips row — the stat chips live on the header band, so
    // each viewport keeps the height (chips.h === 0 is the signal to draw them there).
    const chipsH = four ? 0 : CHIPS_H;
    const chips: Rect = { x: px, y: py + hdrH, w: panelW, h: chipsH };
    const viewport: Rect = {
      x: px,
      y: py + hdrH + chipsH,
      w: panelW,
      h: panelH - hdrH - chipsH,
    };
    const insetW = Math.round(INSET_W_RATIO * viewport.w);
    const insetH = INSET_TITLE_H + Math.round(insetW * INSET_BODY_ASPECT);
    const inset: Rect = {
      x: viewport.x + viewport.w - INSET_MARGIN - insetW,
      y: viewport.y + INSET_MARGIN,
      w: insetW,
      h: insetH,
    };
    return { header: pHeader, chips, viewport, inset };
  });

  return { w, h, header, frame, title, app, appHdr, reference, card, kind: five ? "grid5" : three ? "grid3" : four ? "grid4" : "stack2", panels, watermark };
}

/** A panel label split for display: provider (muted), model name (hero), effort (tag). */
export type PanelLabelParts = { provider: string | null; name: string; effort: string | null };

/**
 * Split a contestantLabel ("OpenAI / GPT 6.2 Astra / thinking:xhigh") into the
 * parts the clip header styles separately. Pure string work so contestantLabel,
 * which the rest of the site reads, stays untouched. A label with no thinking
 * segment has no effort; a lone segment is just the name.
 */
export function splitPanelLabel(label: string): PanelLabelParts {
  const segs = label.split(" / ").map((s) => s.trim()).filter(Boolean);
  let effort: string | null = null;
  const m = segs.length ? /^think(?:ing)?\s*[:=-]\s*(.+)$/i.exec(segs[segs.length - 1]) : null;
  if (m) {
    effort = m[1].trim();
    segs.pop();
  }
  const name = segs.length ? segs[segs.length - 1] : label;
  const provider = segs.length > 1 ? segs.slice(0, -1).join(" / ") : null;
  return { provider, name, effort };
}

/** The layout for a clip with `count` panels (2, 3, 4 or 5); anything else is a caller bug. */
export function layoutForPanels(count: number, reference: boolean): ClipLayout {
  if (count !== 2 && count !== 3 && count !== 4 && count !== 5) throw new Error(`A clip needs 2, 3, 4 or 5 panels, got ${count}`);
  return computeLayout(undefined, undefined, { reference, panels: count });
}

/** Bounding box of every panel (header through viewport) — the grey seam the panels rest on. */
export function panelsBounds(L: ClipLayout): Rect {
  const x0 = Math.min(...L.panels.map((p) => p.header.x));
  const y0 = Math.min(...L.panels.map((p) => p.header.y));
  const x1 = Math.max(...L.panels.map((p) => p.viewport.x + p.viewport.w));
  const y1 = Math.max(...L.panels.map((p) => p.viewport.y + p.viewport.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Filesystem-safe token: collapse runs of unsafe chars to a single dash. */
export function sanitizeToken(s: string): string {
  return s
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

/**
 * Download filename for a clip: `blenderbench__<task>__<a>-vs-<b>.<ext>`, each
 * component sanitized to a filesystem-safe token (slugs' `/` become `-`).
 */
export function clipFilename(
  task: string,
  a: string,
  b: string,
  ext: "webm" | "gif" | "png",
): string {
  return `blenderbench__${sanitizeToken(task)}__${sanitizeToken(a)}-vs-${sanitizeToken(b)}.${ext}`;
}

/**
 * The `npm run clips` invocation that reproduces a clip exported by hand.
 *
 * The export dialog shows this so a framing found by clicking can be recorded in
 * comparisons/comparisons.yaml instead of being lost with the session. The flag
 * shape is a contract with tools/clip-pipeline's argument parser — change one
 * side and the copied command stops working; both sides are tested against the
 * same literal. A 1x zoom is left off because it is the default on both sides.
 */
export function clipReproCommand(task: string, a: string, b: string, zoom: number): string {
  const parts = ["npm run clips --", `--task ${task}`, `--a ${a}`, `--b ${b}`];
  if (Math.abs(zoom - 1) >= 0.01) parts.push(`--zoom ${zoom}`);
  return parts.join(" ");
}

/**
 * Task ids where BOTH contestants `a` and `b` have an entry in `index` (an "ok"
 * run each — the batch checklist is these tasks). Sorted ascending; a contestant
 * compared with itself yields just the tasks it ran. Input is any list carrying
 * `{ task, contestant }`.
 */
export function taskIntersection(
  index: { task: string; contestant: string }[],
  a: string,
  b: string,
): string[] {
  const tasksOf = (who: string) =>
    new Set(index.filter((r) => r.contestant === who).map((r) => r.task));
  const ta = tasksOf(a);
  const tb = tasksOf(b);
  const both = new Set<string>();
  for (const t of ta) if (tb.has(t)) both.add(t);
  return [...both].sort();
}
