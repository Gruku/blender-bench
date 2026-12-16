import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { GIFEncoder, quantize, applyPalette } from "gifenc";
import {
  applyModeLighting,
  buildNeutralRig,
  buildNeutralEnvironment,
  environmentIntensityFor,
  collectModelLights,
  configurePreviewRenderer,
  frameSubject,
  PREVIEW_BG,
} from "./sceneRig";
import { isUprightPlate } from "./sceneFraming";
import { makeNeutralMatcap } from "./sceneMatcap";
import { createShadingController, type ShadingController, type ShadingMode } from "./sceneShading";
import { cameraFromPose, type OrbitPose } from "./viewerSync";
import { clipDurationSec, videoTimeAt } from "./clipTiming";
import { layoutForPanels, panelsBounds, splitPanelLabel, type ClipLayout, type Rect, type PanelLayout } from "./clipLayout";

/**
 * Client-side comparison-clip exporter (web-launch-022). Composes a branded 9:16
 * vertical frame — retro BLENDER-BENCH chrome drawn in 2D, two stacked model
 * panels each a turntable-rotating 3D viewport (offscreen three.js, PREVIEW
 * lighting so it matches the site) with the model's real hero render inset
 * top-right — and encodes it to WebM (MediaRecorder, one 360° turn) or GIF
 * (gifenc, a shorter full-resolution loop).
 *
 * One WebGLRenderer is created per exporter and reused across a whole batch;
 * per-clip scenes/GLBs/images are freed by PreparedClip.dispose() between clips
 * so memory stays flat. drawFrame renders synchronously (three render →
 * drawImage) so reading the canvas back for GIF frames never needs
 * preserveDrawingBuffer.
 */

export type ClipPanelSpec = {
  glbSrc: string | null;
  renderUrl: string | null;
  /** The run's authored animation video (capture.video), or null for a still run. */
  videoSrc?: string | null;
  /** Model label, harness-first (contestantLabel). */
  label: string;
  /** Stat chips, already formatted (e.g. "$0.42", "rating 1523", "12 tool calls"). */
  chips: string[];
  /**
   * The live view to reproduce, or null for the exporter's own default framing in
   * PREVIEW. When set, the panel keeps the user's zoom/height/shading and starts
   * its turntable at their angle — see PreservedView.
   */
  view?: PreservedView | null;
};

/**
 * A live viewport reproduced in an export. Angles and distances arrive RELATIVE
 * to the pane's own auto-framing (see lib/viewerSync), which is also what makes
 * one pane's view meaningful on a DIFFERENT scene in a batch: every clip is
 * framed by its own model, then offset by the same relative view.
 */
export type PreservedView = {
  pose: OrbitPose;
  /** The shading mode the pane is in — the clip renders in it, not always PREVIEW. */
  mode: ShadingMode;
  /** The pane's wireframe overlay, drawn over the shaded mode (a no-op in WIRE mode). */
  wire?: boolean;
};

/**
 * How a panel with no preserved view frames its subject.
 *
 * `subject` (default) frames the model so it fills the panel.
 * `turntable` reproduces the harness capture rig from capture_bpy.py exactly —
 * full scene bounding box, distance = bboxRadius * 3.2, elevation 20deg — so an
 * exported clip matches the run's own `turn_NN.png` frames. Note this inherits
 * the rig's framing behaviour wholesale: on scenes with a large ground plane or
 * backdrop the subject reads small or is occluded, exactly as it does in
 * `turn_NN.png`. That fidelity is the point of the mode; pick `subject` when you
 * want the model to fill the frame instead.
 */
export type ClipFraming = "subject" | "turntable";

export type ClipSpec = {
  /** Task title (header). */
  title: string;
  /** Full task prompt; a short excerpt is drawn if it fits. */
  prompt: string;
  /** Two panels (vertical 1080x1920) or four (landscape 1920x1080, 2x2 grid). */
  panels: ClipPanelSpec[];
  /** Framing for panels with no preserved view. Defaults to "subject". */
  framing?: ClipFraming;
  /**
   * Magnification on top of `subject` framing: 1 fits the whole subject in the
   * panel, 2 halves the camera distance for a tight close-up (the outer scene
   * crops away). Ignored by `turntable`, whose whole point is the harness
   * distance, and by a preserved view, which carries the user's own zoom.
   */
  zoom?: number;
  /**
   * Play each panel's own animation video (`ClipPanelSpec.videoSrc`) instead of the
   * GLB turntable. Off by default so the site's export dialog is unchanged; the
   * pipeline hook turns it on. Only `PreparedClip.frame` seeks videos.
   */
  useVideo?: boolean;
  /**
   * The image the task handed the model (e.g. concept art to build from). When
   * set, the clip shows it in a band above the panels, so a viewer can judge
   * each model against the actual brief instead of in a vacuum.
   */
  reference?: ClipReference | null;
};

export type ClipReference = {
  url: string;
  /** Attribution line the image's licence requires (CC BY), drawn under it. */
  credit: string | null;
};

export type ClipFormat = "webm" | "gif";
export type ClipProgress = { phase: "load" | "encode"; ratio: number };

const WEBM_DURATION_MS = 12_000;
const WEBM_FPS = 30;
// Full-resolution GIF (1080×1920, no downscale) — kept sane on size/time with a
// shorter loop at a lower frame rate.
const GIF_DURATION_MS = 5_000;
const GIF_FPS = 12;

// Palette pulled verbatim from the site so the clip reads as the real booth,
// not an approximation (globals.css .logo/.tag, bench.css .bl-*/.rw-title).
const MAST_BG = "#000000";
const LOGO_ORANGE = "#ff7f00";
const LOGO_YELLOW = "#ffee00";
const LOGO_SHADOW = "#642f00";
const TAG_AMBER = "#ffcc00";
const FRAME_BG = "#8f89a3";
const FRAME_TL = "#c9c4d4";
const FRAME_BR = "#4e4960";
const TITLE_FG = "#efedf5";
const APP_BG = "#a8a8a8";
const APP_BORDER_C = "#3c3c3c";
const HDR_BG = "#8f8f8f";
const HDR_BORDER = "#404040";
const HDR_FG = "#0a0a0a";
const HDR_STATS_FG = "#2e2e2e";
const SEAM_BG = "#7c7c7c";
const CHIP_BG = "#8e8e8e";
const CHIP_TL = "#404040"; // sunken: dark top-left
const CHIP_BR = "#e2e2e2"; // sunken: light bottom-right
const CHIP_FG = "#0a0a0a";
const WM_AMBER = "#ffb04a";
const LABEL_BAND_BG = "#1a1a1a";
const LABEL_MUTED = "#a8a8a8";
const VP_DARK = `#${PREVIEW_BG.toString(16).padStart(6, "0")}`;
const BLACK_FONT = '"Arial Black", "Arial Bold", Arial, sans-serif';
const CHROME_FONT = "Tahoma, Verdana, sans-serif";

/* ----------------------------- 2D chrome drawing ---------------------------- */

function fillRect(ctx: CanvasRenderingContext2D, r: Rect, color: string): void {
  ctx.fillStyle = color;
  ctx.fillRect(r.x, r.y, r.w, r.h);
}

/**
 * Draw a two-tone bevel border (CSS `border-color: tl br br tl`): top+left in
 * `tl`, right+bottom in `br`, `w` px thick. Raised = light tl / dark br; sunken
 * flips them. Uses fillRect for crisp edges at any scale.
 */
function border2(ctx: CanvasRenderingContext2D, r: Rect, tl: string, br: string, w = 1): void {
  ctx.fillStyle = tl;
  ctx.fillRect(r.x, r.y, r.w, w); // top
  ctx.fillRect(r.x, r.y, w, r.h); // left
  ctx.fillStyle = br;
  ctx.fillRect(r.x + r.w - w, r.y, w, r.h); // right
  ctx.fillRect(r.x, r.y + r.h - w, r.w, w); // bottom
}

/** Single-color 1px border (e.g. the .bl-app frame). */
function borderSolid(ctx: CanvasRenderingContext2D, r: Rect, color: string, w = 1): void {
  border2(ctx, r, color, color, w);
}

/** Bottom edge only (e.g. .rw-title / .bl-hdr border-bottom). */
function borderBottom(ctx: CanvasRenderingContext2D, r: Rect, color: string): void {
  fillRect(ctx, { x: r.x, y: r.y + r.h - 1, w: r.w, h: 1 }, color);
}

/** Truncate `text` with an ellipsis so it fits `maxW` at the current font. */
function fitText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (ctx.measureText(text).width <= maxW) return text;
  let s = text;
  while (s.length > 1 && ctx.measureText(s + "…").width > maxW) s = s.slice(0, -1);
  return s + "…";
}

/** Draw a sunken `.bl-num`-style stat chip, returning its drawn width. */
function blNumWidth(ctx: CanvasRenderingContext2D, text: string, fontPx = 18, padX = 12): number {
  ctx.font = `700 ${fontPx}px ${CHROME_FONT}`;
  return Math.ceil(ctx.measureText(text).width) + padX * 2;
}

function drawBlNum(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, h: number, fontPx = 18, padX = 12): number {
  const w = blNumWidth(ctx, text, fontPx, padX);
  fillRect(ctx, { x, y, w, h }, CHIP_BG);
  border2(ctx, { x, y, w, h }, CHIP_TL, CHIP_BR, 1);
  ctx.fillStyle = CHIP_FG;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  ctx.fillText(text, x + w / 2, y + h / 2 + 1);
  return w;
}

/** Set letterSpacing when the browser supports it (Chrome 99+); no-op otherwise. */
function setLetterSpacing(ctx: CanvasRenderingContext2D, value: string): void {
  if ("letterSpacing" in ctx) (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = value;
}

/** The site masthead: black band, BLENDER-BENCH wordmark + italic tagline. */
function drawMasthead(ctx: CanvasRenderingContext2D, L: ClipLayout): void {
  fillRect(ctx, L.header, MAST_BG);

  // Wordmark: "BLENDER-" orange + "BENCH" yellow, Arial Black, 1px tracking, hard
  // offset shadow — the exact .logo treatment. Centered.
  const p1 = "BLENDER-";
  const p2 = "BENCH";
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  // The 4-up landscape clip has a shorter band, so the wordmark and tagline shrink.
  const compact = L.kind !== "stack2";
  ctx.font = `900 ${compact ? 46 : 62}px ${BLACK_FONT}`;
  setLetterSpacing(ctx, "1px");
  const w1 = ctx.measureText(p1).width;
  const w2 = ctx.measureText(p2).width;
  const startX = (L.w - (w1 + w2)) / 2;
  const baseY = compact ? 58 : 86;
  const shadow = compact ? 2 : 3;
  ctx.fillStyle = LOGO_SHADOW;
  ctx.fillText(p1, startX + shadow, baseY + shadow);
  ctx.fillText(p2, startX + w1 + shadow, baseY + shadow);
  ctx.fillStyle = LOGO_ORANGE;
  ctx.fillText(p1, startX, baseY);
  ctx.fillStyle = LOGO_YELLOW;
  ctx.fillText(p2, startX + w1, baseY);
  setLetterSpacing(ctx, "0px");

  ctx.font = `italic 400 ${compact ? 18 : 23}px Verdana, Geneva, sans-serif`;
  ctx.fillStyle = TAG_AMBER;
  ctx.textAlign = "center";
  ctx.fillText(
    fitText(ctx, "~ which robot blends best? LLMs battle inside Blender, you pick the winner ~", L.w - 60),
    L.w / 2,
    compact ? 84 : 132,
  );
}

/** Watermark strip: site URL, centered on black. */
function drawWatermark(ctx: CanvasRenderingContext2D, L: ClipLayout): void {
  const w = L.watermark;
  fillRect(ctx, w, MAST_BG);
  fillRect(ctx, { x: w.x, y: w.y, w: w.w, h: 3 }, LOGO_ORANGE);
  ctx.font = '700 24px Consolas, "Courier New", monospace';
  ctx.fillStyle = WM_AMBER;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("blenderbench.realityreprojector.com", w.x + w.w / 2, w.y + w.h / 2 + 1);
}

/**
 * The booth window chrome around the two panels: the purple-grey `.bl-frame`
 * bevel, its `.bl-title` bar (lamp + caption), the grey `.bl-app` window and its
 * `.bl-hdr` strip, plus the grey seam the two panels sit on.
 */
function drawFrameChrome(ctx: CanvasRenderingContext2D, L: ClipLayout, spec: ClipSpec): void {
  fillRect(ctx, L.frame, FRAME_BG);
  border2(ctx, L.frame, FRAME_TL, FRAME_BR, 2);

  // .bl-title bar (sits on the frame's purple-grey fill).
  const t = L.title;
  const lamp = 13;
  const lampY = t.y + (t.h - lamp) / 2;
  fillRect(ctx, { x: t.x + 4, y: lampY, w: lamp, h: lamp }, FRAME_TL);
  borderSolid(ctx, { x: t.x + 4, y: lampY, w: lamp, h: lamp }, FRAME_BR, 1);
  ctx.font = `700 16px ${CHROME_FONT}`;
  ctx.fillStyle = TITLE_FG;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const cap = `Blender-Bench — model face-off · ${spec.title}`;
  ctx.fillText(fitText(ctx, cap, t.w - lamp - 20), t.x + 4 + lamp + 8, t.y + t.h / 2 + 1);

  // .bl-app window.
  fillRect(ctx, L.app, APP_BG);
  borderSolid(ctx, L.app, APP_BORDER_C, 1);

  // .bl-hdr strip: brand + a prompt excerpt on the right (the booth's stats slot).
  fillRect(ctx, L.appHdr, HDR_BG);
  borderBottom(ctx, L.appHdr, HDR_BORDER);
  ctx.font = `700 14px ${CHROME_FONT}`;
  ctx.fillStyle = HDR_FG;
  ctx.textAlign = "left";
  ctx.fillText("Blender-Bench V1.0", L.appHdr.x + 10, L.appHdr.y + L.appHdr.h / 2 + 1);
  if (spec.prompt) {
    ctx.font = `400 13px ${CHROME_FONT}`;
    ctx.fillStyle = HDR_STATS_FG;
    ctx.textAlign = "right";
    ctx.fillText(fitText(ctx, spec.prompt, L.appHdr.w * 0.62), L.appHdr.x + L.appHdr.w - 10, L.appHdr.y + L.appHdr.h / 2 + 1);
  }

  // Grey seam the panels rest on (only the 3px gutters between them show).
  fillRect(ctx, panelsBounds(L), SEAM_BG);
}

/**
 * Draw a panel's static chrome — the `.rw-title` viewport header
 * ("3D Viewport — <model>" + "User Persp"), the row of sunken `.bl-num` stat
 * chips, and the dark viewport placeholder the rotating 3D render overdraws.
 */
function drawPanelChrome(ctx: CanvasRenderingContext2D, p: PanelLayout, spec: ClipPanelSpec, finalRender = false): void {
  // Viewport header strip.
  // Dark band (masthead palette) so the model name and effort stand out from the
  // grey chrome; identical treatment for every panel so none looks favoured.
  fillRect(ctx, p.header, LABEL_BAND_BG);
  borderBottom(ctx, p.header, HDR_BORDER);
  const cy = p.header.y + p.header.h / 2 + 1;
  const left = p.header.x + 12;
  ctx.textBaseline = "middle";
  // 4-up (no chips row): the stat chips take the right side of the band.
  // 2-up: the small mode text ("3D Viewport" / "Final render") sits there.
  const chipsInHeader = p.chips.h === 0;
  const { provider, name, effort } = splitPanelLabel(spec.label);
  let modeW: number;
  if (chipsInHeader) {
    // The model name is the point of the band: it must never be cut. Chips give
    // way first, the rating chip before tool calls before cost.
    const minPx = p.header.w < 700 ? 20 : 22;
    ctx.font = `800 ${minPx}px ${CHROME_FONT}`;
    const nameMin = ctx.measureText(name).width;
    ctx.font = `700 20px ${CHROME_FONT}`;
    const tagMin = effort ? ctx.measureText(`effort: ${effort}`).width + 32 : 0;
    const room = p.header.w - 24 - 16 - nameMin - tagMin;
    const gap = 6;
    const keep = spec.chips.map((c, i) => ({ c, i, w: blNumWidth(ctx, c, 15, 8) }));
    const width = () => keep.reduce((a, k) => a + k.w, 0) + gap * Math.max(0, keep.length - 1);
    for (const drop of [1, 2, 0]) {
      if (width() <= room) break;
      const at = keep.findIndex((k) => k.i === drop);
      if (at >= 0) keep.splice(at, 1);
    }
    const chipH = 28;
    const chipY = p.header.y + (p.header.h - chipH) / 2;
    modeW = width();
    let cx = p.header.x + p.header.w - 12 - modeW;
    for (const k of keep) cx += drawBlNum(ctx, k.c, cx, chipY, chipH, 15, 8) + gap;
  } else {
    ctx.font = `400 13px ${CHROME_FONT}`;
    ctx.fillStyle = LABEL_MUTED;
    ctx.textAlign = "right";
    const mode = finalRender ? "Final render" : "3D Viewport";
    modeW = ctx.measureText(mode).width;
    ctx.fillText(mode, p.header.x + p.header.w - 12, cy);
  }

  const effortText = effort ? `effort: ${effort}` : null;
  ctx.font = `700 20px ${CHROME_FONT}`;
  const tagW = effortText ? Math.ceil(ctx.measureText(effortText).width) + 20 : 0;
  const avail = p.header.w - 24 - modeW - 16;
  // Largest name size (<=28px) that fits next to the effort tag; the provider is
  // optional context and only drawn when it still fits after that.
  const maxPx = p.header.h >= 50 ? 28 : 26;
  let px = maxPx;
  const nameFont = (n: number) => `800 ${n}px ${CHROME_FONT}`;
  const minPx = p.header.w < 700 ? 20 : 22; // 5-up panels are narrower
  for (; px > minPx; px--) {
    ctx.font = nameFont(px);
    if (ctx.measureText(name).width + (tagW ? tagW + 12 : 0) <= avail) break;
  }
  ctx.font = nameFont(px);
  const nameText = fitText(ctx, name, avail - (tagW ? tagW + 12 : 0));
  const nameW = ctx.measureText(nameText).width;
  let x = left;
  if (provider) {
    ctx.font = `400 15px ${CHROME_FONT}`;
    const provW = ctx.measureText(provider).width + 10;
    if (provW + nameW + (tagW ? tagW + 12 : 0) <= avail) {
      ctx.fillStyle = LABEL_MUTED;
      ctx.textAlign = "left";
      ctx.fillText(provider, x, cy);
      x += provW;
    }
  }
  ctx.font = nameFont(px);
  ctx.fillStyle = LOGO_YELLOW;
  ctx.textAlign = "left";
  ctx.fillText(nameText, x, cy);
  x += nameW + 12;
  if (effortText) {
    const th = Math.min(30, p.header.h - 12);
    const tag: Rect = { x, y: p.header.y + (p.header.h - th) / 2, w: tagW, h: th };
    fillRect(ctx, tag, TAG_AMBER);
    borderSolid(ctx, tag, LOGO_ORANGE, 1);
    ctx.font = `700 20px ${CHROME_FONT}`;
    ctx.fillStyle = HDR_FG;
    ctx.textAlign = "center";
    ctx.fillText(effortText, tag.x + tag.w / 2, tag.y + tag.h / 2 + 1);
  }

  // Chip row on the app-grey background.
  if (!chipsInHeader) {
    fillRect(ctx, p.chips, APP_BG);
    const chipH = 28;
    const chipY = p.chips.y + (p.chips.h - chipH) / 2;
    let cx = p.chips.x + 10;
    for (const chip of spec.chips) {
      cx += drawBlNum(ctx, chip, cx, chipY, chipH) + 8;
    }
  }

  // Viewport placeholder (the 3D render composites over this each frame).
  fillRect(ctx, p.viewport, VP_DARK);
}

/**
 * Burn the preserved view's parameters into the frame, bottom-left of the panel's
 * viewport. The user asked for the view to be STATED in the exported file, and
 * chose the caption over a sidecar: a clip gets reposted and re-shared detached
 * from any companion file, so the only claim that survives is one in the pixels.
 * No-op for a default-framed panel, which has no user view to report.
 */
function drawViewCaption(ctx: CanvasRenderingContext2D, p: PanelLayout, text: string | null): void {
  if (!text) return;
  ctx.font = `700 15px ${CHROME_FONT}`;
  const padX = 9;
  const h = 24;
  const w = Math.ceil(ctx.measureText(text).width) + padX * 2;
  const x = p.viewport.x + 10;
  const y = p.viewport.y + p.viewport.h - h - 10;
  // Same sunken .bl-num treatment as the stat chips, so it reads as part of the
  // booth chrome rather than a watermark stuck on top.
  fillRect(ctx, { x, y, w, h }, CHIP_BG);
  border2(ctx, { x, y, w, h }, CHIP_TL, CHIP_BR, 1);
  ctx.fillStyle = CHIP_FG;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  ctx.fillText(text, x + padX, y + h / 2 + 1);
}

/**
 * The caption's wording. Degrees and a zoom multiple rather than raw radians and
 * world units: the numbers are there to be read and compared between two panels,
 * and only the ratio is meaningful across differently-scaled models.
 */
/**
 * The caption a panel earns, or null for one that needs none. A preserved view is
 * always stated. So is anything a close-up did to the scene — a crop, or a hidden
 * backdrop — because both are claims about the model: the viewer is seeing less
 * than the run contains and the frames must say so once they are detached from
 * this dialog. Plain fit-to-frame framing changes nothing and goes uncaptioned.
 */
export function panelCaptionText(
  view: PreservedView | null,
  framing: ClipFraming,
  zoom: number,
  hiddenPlates = 0,
): string | null {
  if (view) return viewCaptionText(view);
  if (framing === "turntable") return null;
  const parts: string[] = [];
  if (Math.abs(zoom - 1) >= 0.01) parts.push(`close-up ${zoom.toFixed(2).replace(/\.?0+$/, "")}×`);
  if (hiddenPlates > 0) parts.push(hiddenPlates === 1 ? "backdrop hidden" : `${hiddenPlates} backdrops hidden`);
  if (!parts.length) return null;
  return `${parts.join(" · ")} · PREVIEW`;
}

export function viewCaptionText(view: PreservedView): string {
  const deg = (rad: number) => Math.round((rad * 180) / Math.PI);
  // Azimuth normalised to 0..359 so it never reads as a negative angle; elevation
  // as degrees ABOVE the horizon (polar is measured from straight up).
  const az = ((deg(view.pose.azimuth) % 360) + 360) % 360;
  const el = 90 - deg(view.pose.polar);
  const zoom = view.pose.radiusRatio;
  return `az ${az}° · el ${el}° · zoom ${zoom.toFixed(2)}× · ${view.mode.toUpperCase()}`;
}

/**
 * Draw a panel's foreground chrome: the hero-render inset framed like the booth's
 * "Render Window — hero" window, top-right of the viewport. No-op when the run
 * has no hero render (panel shows the bare turntable). `img` is preloaded or null.
 */
function drawPanelInset(ctx: CanvasRenderingContext2D, p: PanelLayout, img: HTMLImageElement | null): void {
  if (!img) return;
  const box = p.inset;
  const titleH = 20;
  fillRect(ctx, box, APP_BG);
  borderSolid(ctx, box, APP_BORDER_C, 1);
  fillRect(ctx, { x: box.x + 1, y: box.y + 1, w: box.w - 2, h: titleH }, HDR_BG);
  borderBottom(ctx, { x: box.x + 1, y: box.y + 1, w: box.w - 2, h: titleH }, HDR_BORDER);
  ctx.font = `700 12px ${CHROME_FONT}`;
  ctx.fillStyle = HDR_FG;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("Render Window — hero", box.x + 8, box.y + 1 + titleH / 2 + 1);
  // Image body (contain, black letterbox).
  const area: Rect = { x: box.x + 1, y: box.y + 1 + titleH, w: box.w - 2, h: box.h - 2 - titleH };
  fillRect(ctx, area, "#000");
  const scale = Math.min(area.w / img.width, area.h / img.height);
  const dw = img.width * scale;
  const dh = img.height * scale;
  ctx.drawImage(img, area.x + (area.w - dw) / 2, area.y + (area.h - dh) / 2, dw, dh);
}

/** Greedy word wrap into at most `maxLines` lines, the last one ellipsised. */
function wrapText(ctx: CanvasRenderingContext2D, text: string, maxW: number, maxLines: number): string[] {
  const words = text.replace(/\s+/g, " ").trim().split(" ");
  const lines: string[] = [];
  let line = "";
  for (let i = 0; i < words.length; i++) {
    const next = line ? `${line} ${words[i]}` : words[i];
    if (ctx.measureText(next).width <= maxW || !line) {
      line = next;
      continue;
    }
    lines.push(line);
    line = words[i];
    if (lines.length === maxLines - 1) {
      lines.push(fitText(ctx, words.slice(i).join(" "), maxW));
      return lines;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * The reference band: the image the task gave the model, in a "Reference" window
 * on the left, and on the right what it is (the brief, then the licence credit).
 */
function drawReference(ctx: CanvasRenderingContext2D, L: ClipLayout, spec: ClipSpec, img: HTMLImageElement): void {
  const band = L.reference;
  if (!band) return;
  const titleH = 24;
  const column = L.kind === "grid4";
  fillRect(ctx, band, APP_BG);
  const head: Rect = { x: band.x, y: band.y, w: band.w, h: titleH };
  fillRect(ctx, head, HDR_BG);
  borderBottom(ctx, head, HDR_BORDER);
  ctx.font = `700 15px ${CHROME_FONT}`;
  ctx.fillStyle = HDR_FG;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const who = whoGotIt(spec.panels.length);
  ctx.fillText(
    fitText(ctx, `Image Editor — reference given to ${who}`, head.w - 20),
    head.x + 10,
    head.y + titleH / 2 + 1,
  );

  const pad = 10;
  if (column) {
    // Left column: image on top, then THE BRIEF + wrapped prompt, credit pinned
    // to the bottom.
    const tw = band.w - 2 * pad;
    const bodyTop = band.y + titleH + pad;
    const bodyBottom = band.y + band.h - pad;
    const maxImgH = Math.round((bodyBottom - bodyTop) * 0.42);
    const scale = Math.min(tw / img.naturalWidth, maxImgH / img.naturalHeight);
    const iw = Math.round(img.naturalWidth * scale);
    const ih = Math.round(img.naturalHeight * scale);
    const ix = band.x + pad + Math.round((tw - iw) / 2);
    fillRect(ctx, { x: ix - 1, y: bodyTop - 1, w: iw + 2, h: ih + 2 }, "#000");
    ctx.drawImage(img, ix, bodyTop, iw, ih);

    const credit = spec.reference?.credit ? (ctx.font = `italic 400 13px ${CHROME_FONT}`, wrapText(ctx, spec.reference.credit, tw, 4)) : [];
    const creditTop = bodyBottom - credit.length * 17;
    const tx = band.x + pad;
    const headY = bodyTop + ih + 26;
    ctx.fillStyle = HDR_FG;
    ctx.font = `900 24px ${BLACK_FONT}`;
    ctx.fillText(fitText(ctx, "THE BRIEF", tw), tx, headY);
    ctx.font = `400 16px ${CHROME_FONT}`;
    ctx.fillStyle = HDR_STATS_FG;
    const lineH = 21;
    const maxLines = Math.max(1, Math.floor((creditTop - 8 - (headY + 22)) / lineH));
    wrapText(ctx, spec.prompt, tw, maxLines).forEach((line, i) => ctx.fillText(line, tx, headY + 28 + i * lineH));
    ctx.font = `italic 400 13px ${CHROME_FONT}`;
    credit.forEach((line, i) => ctx.fillText(line, tx, creditTop + 8 + i * 17));
    return;
  }

  const bodyY = band.y + titleH + pad;
  const bodyH = band.h - titleH - 2 * pad;
  // The 3-/5-up card cells are narrower than a 2-up band, so the image takes less width.
  const scale = Math.min((band.w * (L.kind === "grid5" ? 0.42 : L.kind === "grid3" ? 0.5 : 0.6)) / img.naturalWidth, bodyH / img.naturalHeight);
  const iw = Math.round(img.naturalWidth * scale);
  const ih = Math.round(img.naturalHeight * scale);
  const imgRect: Rect = { x: band.x + pad, y: bodyY + (bodyH - ih) / 2, w: iw, h: ih };
  fillRect(ctx, { x: imgRect.x - 1, y: imgRect.y - 1, w: iw + 2, h: ih + 2 }, "#000");
  ctx.drawImage(img, imgRect.x, imgRect.y, iw, ih);

  const tx = imgRect.x + iw + 16;
  const tw = band.x + band.w - pad - tx;
  ctx.fillStyle = HDR_FG;
  ctx.font = `900 26px ${BLACK_FONT}`;
  ctx.fillText(fitText(ctx, "THE BRIEF", tw), tx, bodyY + 16);
  ctx.font = `400 16px ${CHROME_FONT}`;
  ctx.fillStyle = HDR_STATS_FG;
  const brief = wrapText(ctx, spec.prompt, tw, spec.reference?.credit ? 9 : 12);
  brief.forEach((line, i) => ctx.fillText(line, tx, bodyY + 48 + i * 21));
  if (spec.reference?.credit) {
    ctx.font = `italic 400 13px ${CHROME_FONT}`;
    const credit = wrapText(ctx, spec.reference.credit, tw, 3);
    credit.forEach((line, i) => ctx.fillText(line, tx, bodyY + bodyH - (credit.length - 1 - i) * 17 - 6));
  }
}

/** "both models" / "all three models" … for the reference and brief headers. */
function whoGotIt(n: number): string {
  return n === 2 ? "both models" : `all ${["three", "four", "five"][n - 3] ?? n} models`;
}

/**
 * The 3-/5-up card cell: the reference + brief when the task has a reference image,
 * otherwise a plain brief card (THE BRIEF, the task title, the wrapped prompt).
 */
function drawCardCell(ctx: CanvasRenderingContext2D, L: ClipLayout, spec: ClipSpec, img: HTMLImageElement | null): void {
  if (img) return drawReference(ctx, L, spec, img);
  const card = L.card;
  if (!card) return;
  const titleH = 24;
  const pad = 14;
  fillRect(ctx, card, APP_BG);
  const head: Rect = { x: card.x, y: card.y, w: card.w, h: titleH };
  fillRect(ctx, head, HDR_BG);
  borderBottom(ctx, head, HDR_BORDER);
  ctx.font = `700 15px ${CHROME_FONT}`;
  ctx.fillStyle = HDR_FG;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(`Task brief — given to ${whoGotIt(spec.panels.length)}`, head.x + 10, head.y + titleH / 2 + 1);
  const tw = card.w - 2 * pad;
  let y = card.y + titleH + pad + 14;
  ctx.font = `900 28px ${BLACK_FONT}`;
  ctx.fillStyle = HDR_FG;
  ctx.fillText(fitText(ctx, "THE BRIEF", tw), card.x + pad, y);
  y += 30;
  ctx.font = `700 18px ${CHROME_FONT}`;
  ctx.fillText(fitText(ctx, spec.title, tw), card.x + pad, y);
  y += 26;
  ctx.font = `400 16px ${CHROME_FONT}`;
  ctx.fillStyle = HDR_STATS_FG;
  const lines = Math.max(1, Math.floor((card.y + card.h - pad - y) / 21));
  wrapText(ctx, spec.prompt, tw, lines).forEach((line, i) => ctx.fillText(line, card.x + pad, y + i * 21));
}

/** Load the clip's reference image, failing clearly rather than drawing a clip without it. */
async function loadReference(spec: ClipSpec): Promise<HTMLImageElement | null> {
  if (!spec.reference) return null;
  const img = await loadImage(spec.reference.url);
  if (!img || !img.naturalWidth) throw new Error(`Reference image could not be loaded: ${spec.reference.url}`);
  return img;
}

/* --------------------------------- 3D panels -------------------------------- */

type PanelScene = {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  /** What the turntable orbits: the framing centre, or the user's pan target. */
  center: THREE.Vector3;
  radius: number;
  elevation: number;
  /** Where the sweep starts. Default framing uses a fixed 3/4 view; a preserved
   *  view starts (and ends) at the angle the user left the pane at. */
  startAngle: number;
  gltfRoot: THREE.Object3D;
  shading: ShadingController | null;
  /** Upright set plates hidden so the orbit can see the model (close-up only). */
  hiddenPlates: number;
};

/**
 * Hide upright backdrop/side-wall plates so a close-up orbit isn't spent staring
 * at the back of one, and report how many went. Returns 0 for scenes with no such
 * set, which is most of them. Floors are never touched — see isUprightPlate.
 */
export function hideUprightPlates(root: THREE.Object3D): number {
  root.updateMatrixWorld(true);
  const size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3());
  const sceneMax = Math.max(size.x, size.y, size.z) || 1;
  let hidden = 0;
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const s = new THREE.Box3().setFromObject(mesh).getSize(new THREE.Vector3());
    if (!isUprightPlate({ x: s.x, y: s.y, z: s.z }, sceneMax)) return;
    mesh.visible = false;
    hidden++;
  });
  return hidden;
}

/** The exporter's own 3/4 view, used when no live view is preserved. */
const DEFAULT_START_ANGLE = Math.PI * 0.25;

// Fallback distance for a preserved view whose horizontal radius degenerates to
// zero (a straight-down pose): near enough to the subject to stay a turntable.
const DEFAULT_RADIUS_K = 0.82;

// Default (`subject`) framing. The camera distance is SOLVED so the subject fills
// the panel — see closeupRig — rather than taken as a fixed multiple of
// frameSubject().dist, which left a constant ~1.4x of dead grey around every
// model regardless of its shape. Elevation is a fixed three-quarter angle.
const CLOSEUP_ELEV_RAD = (24 * Math.PI) / 180;
// Breathing room around the fitted subject so it never kisses the panel edge.
const CLOSEUP_MARGIN = 1.06;

// The harness capture rig, mirrored from harness/blenderbench/blender/capture_bpy.py
// so a `turntable`-framed clip matches the run's own turn_NN.png frames. Keep these
// in step with that file: radius is derived from the FULL scene bbox (half its
// diagonal, floored at 0.5), the camera sits at 3.2x that, elevated 20 degrees.
const HARNESS_TURNTABLE_DIST_K = 3.2;
const HARNESS_TURNTABLE_ELEV_RAD = (20 * Math.PI) / 180;
const HARNESS_MIN_RADIUS = 0.5;
// Blender's ang=0 puts the camera on +X. glTF export maps Blender +X to glTF +X,
// and aimTurntable places the camera at (sin, cos) — so +X is a quarter turn in.
const HARNESS_TURNTABLE_START_ANGLE = Math.PI / 2;

/**
 * The harness capture rig for a scene's FULL bounding box, in the turntable's own
 * terms (horizontal radius + height above centre).
 *
 * Deliberately uses the whole bbox rather than the subject box: reproducing
 * `turn_NN.png` means reproducing its distance too, backdrop plates and ground
 * planes included. Those plates are often built only to flatter the hero render,
 * and the standardized turntable is what shows them.
 */
export function harnessTurntableRig(box: THREE.Box3): {
  center: THREE.Vector3;
  radius: number;
  elevation: number;
  startAngle: number;
} {
  const size = box.getSize(new THREE.Vector3());
  const bboxRadius = Math.max(size.length() / 2, HARNESS_MIN_RADIUS);
  const dist = bboxRadius * HARNESS_TURNTABLE_DIST_K;
  return {
    center: box.getCenter(new THREE.Vector3()),
    radius: dist * Math.cos(HARNESS_TURNTABLE_ELEV_RAD),
    elevation: dist * Math.sin(HARNESS_TURNTABLE_ELEV_RAD),
    startAngle: HARNESS_TURNTABLE_START_ANGLE,
  };
}

/**
 * Solve the default turntable rig: the closest the camera can sit and still hold
 * the whole subject box inside a `fovDeg`/`aspect` panel, divided by `zoom`.
 *
 * Fitted against the box's horizontal DIAGONAL rather than one side, because the
 * camera orbits: whatever the widest silhouette is, some azimuth points it at the
 * lens, and fitting the near side would clip the model halfway round. The
 * elevated camera also tips the footprint toward the lens, which is why the
 * vertical fit adds a share of that diagonal to the model's own height.
 *
 * `zoom` > 1 deliberately breaks the fit — a close-up crops the outer scene, which
 * on a landscape (a village on a 76m ground slab) is the only way to read the
 * models' actual work instead of the slab.
 */
export function closeupRig(
  box: THREE.Box3,
  aspect: number,
  fovDeg: number,
  zoom: number,
): { center: THREE.Vector3; radius: number; elevation: number; startAngle: number } {
  const size = box.getSize(new THREE.Vector3());
  const halfDiag = Math.hypot(size.x, size.z) / 2;
  const halfH = size.y / 2;
  const tanV = Math.tan((fovDeg * Math.PI) / 360);
  const tanH = tanV * aspect;
  const projH = halfH * Math.cos(CLOSEUP_ELEV_RAD) + halfDiag * Math.sin(CLOSEUP_ELEV_RAD);
  const fit = Math.max(projH / tanV, halfDiag / Math.max(tanH, 1e-6));
  const dist = (Math.max(fit, 1e-6) * CLOSEUP_MARGIN) / Math.max(zoom, 0.05);
  return {
    center: box.getCenter(new THREE.Vector3()),
    radius: dist * Math.cos(CLOSEUP_ELEV_RAD),
    elevation: dist * Math.sin(CLOSEUP_ELEV_RAD),
    startAngle: DEFAULT_START_ANGLE,
  };
}

/**
 * Load a GLB and build a lit scene + turntable camera for one panel.
 *
 * With no preserved view this is the original behaviour exactly: auto-framed,
 * PREVIEW-lit, fixed 3/4 start. With one, the camera's height, distance and start
 * angle come from the user's live pane and the scene renders in their shading
 * mode — reproducing what they set up rather than a stock orbit.
 */
async function buildPanelScene(
  loader: GLTFLoader,
  src: string,
  vp: Rect,
  view: PreservedView | null,
  env: THREE.Texture,
  framingMode: ClipFraming = "subject",
  zoom = 1,
): Promise<PanelScene> {
  const gltf = await loader.loadAsync(src);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(PREVIEW_BG);
  const rig = buildNeutralRig(scene);
  // SCENE LIGHTS on a light-less GLB needs the same honest ambient floor the
  // viewer applies; applyModeLighting owns that rule for both.
  const ambient = new THREE.AmbientLight(0xffffff, 0);
  scene.add(ambient);
  scene.add(gltf.scene);
  const hasModel = collectModelLights(gltf.scene).length > 0;

  const mode: ShadingMode = view?.mode ?? "preview";
  // Same neutral IBL the site's viewer uses, at the same per-mode strength, so
  // metals read identically in a clip and on the leaderboard (shared-helper parity).
  scene.environment = env;
  scene.environmentIntensity = environmentIntensityFor(mode);
  applyModeLighting(mode, rig, ambient, hasModel);
  // WIRE/SOLID swap materials; PREVIEW/SCENE keep the authored ones. Only pay for
  // a controller (and a matcap) when the mode actually needs one.
  const overlay = view?.wire === true;
  const shading =
    mode === "wire" || mode === "solid" || overlay
      ? createShadingController(gltf.scene, { matcap: makeNeutralMatcap(), initial: mode, overlay })
      : null;

  const framing = frameSubject(gltf.scene);
  const fov = 45;
  const camera = new THREE.PerspectiveCamera(fov, vp.w / vp.h, framing.maxDim / 100, framing.maxDim * 100);

  if (!view) {
    if (framingMode === "turntable") {
      // Fidelity mode: the harness rig, whole scene, nothing hidden.
      const rig = harnessTurntableRig(framing.box);
      return { scene, camera, ...rig, gltfRoot: gltf.scene, shading, hiddenPlates: 0 };
    }
    const hiddenPlates = hideUprightPlates(gltf.scene);
    const rig = closeupRig(framing.subject, vp.w / vp.h, fov, zoom);
    return { scene, camera, ...rig, gltfRoot: gltf.scene, shading, hiddenPlates };
  }

  // Re-inflate the pane's relative pose against THIS scene's framing, then split
  // it into the turntable's terms: orbit the user's target, at their horizontal
  // distance and height, starting from their angle.
  const { position, target } = cameraFromPose(view.pose, {
    center: { x: framing.center.x, y: framing.center.y, z: framing.center.z },
    dist: framing.dist,
  });
  const center = new THREE.Vector3(target.x, target.y, target.z);
  const dx = position.x - target.x;
  const dz = position.z - target.z;
  return {
    scene,
    camera,
    center,
    // Horizontal radius only: height is carried separately so the sweep stays a
    // level turntable rather than tilting through the model.
    radius: Math.hypot(dx, dz) || framing.dist * DEFAULT_RADIUS_K,
    elevation: position.y - target.y,
    startAngle: Math.atan2(dx, dz),
    gltfRoot: gltf.scene,
    shading,
    // A preserved view is the user's own pane, set and all.
    hiddenPlates: 0,
  };
}

/** Point a panel's turntable camera at phase `t` ∈ [0,1) of one full rotation. */
function aimTurntable(p: PanelScene, t: number): void {
  const angle = t * Math.PI * 2 + p.startAngle;
  p.camera.position.set(
    p.center.x + Math.sin(angle) * p.radius,
    p.center.y + p.elevation,
    p.center.z + Math.cos(angle) * p.radius,
  );
  p.camera.lookAt(p.center);
  p.camera.updateProjectionMatrix();
}

/** Recursively dispose geometries + materials under a root. */
function disposeRoot(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose?.();
    const mat = mesh.material;
    if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
    else (mat as THREE.Material | undefined)?.dispose?.();
  });
}

/* --------------------------------- helpers ---------------------------------- */

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function pickWebmMime(): string {
  const candidates = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
  for (const m of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
  }
  return "video/webm";
}

/**
 * Yield to the event loop so the progress UI paints and the main thread stays
 * responsive between GIF frames. Uses a MessageChannel rather than
 * requestAnimationFrame/setTimeout: those are throttled to ~1 Hz in a
 * backgrounded tab, which would stall a batch encode, whereas MessageChannel
 * postMessage fires promptly regardless of tab visibility.
 */
function yieldToUI(): Promise<void> {
  return new Promise<void>((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(0);
  });
}

/* --------------------------------- exporter --------------------------------- */

export type PreparedClip = {
  encode(format: ClipFormat, onProgress: (p: ClipProgress) => void): Promise<Blob>;
  /**
   * One composited frame at phase `t`, as a PNG data URL — the same pixels
   * `encode` would emit, without the multi-minute encode. Framing decisions
   * (which ZOOM reads best for a scene) only need a frame, and paying for a full
   * GIF to see one is what made picking a zoom a guessing game.
   */
  snapshot(t: number): string;
  /**
   * Deterministic frame for the pipeline's MP4/GIF: seeks any animation videos to
   * phase `t` ∈ [0,1) of the clip, draws, and returns a JPEG (quality 0..1) or PNG
   * data URL. Unlike `encode`, nothing here depends on wall-clock time.
   */
  frame(t: number, format: "jpeg" | "png", quality?: number): Promise<string>;
  /** Clip length in seconds: longest animation video (capped) or one turntable turn. */
  durationSec: number;
  width: number;
  height: number;
  dispose(): void;
};

type PanelVideo = { el: HTMLVideoElement; duration: number };

function onceEvent(el: HTMLElement, ok: string, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error(`video: no "${ok}" within ${timeoutMs}ms (${(el as HTMLVideoElement).src})`)), timeoutMs);
    const done = (err?: Error) => {
      clearTimeout(timer);
      el.removeEventListener(ok, onOk);
      el.removeEventListener("error", onErr);
      err ? reject(err) : resolve();
    };
    const onOk = () => done();
    const onErr = () => done(new Error(`video failed to load: ${(el as HTMLVideoElement).src}`));
    el.addEventListener(ok, onOk);
    el.addEventListener("error", onErr);
  });
}

/** Seek and wait for the frame to be ready; resolves at once if already there. */
async function seekVideo(el: HTMLVideoElement, time: number): Promise<void> {
  if (Math.abs(el.currentTime - time) < 1e-3 && el.readyState >= 2) return;
  const seeked = onceEvent(el, "seeked");
  el.currentTime = time;
  await seeked;
}

/** Load a run's animation video for frame-exact seeking. */
async function loadPanelVideo(src: string): Promise<PanelVideo> {
  const el = document.createElement("video");
  el.muted = true;
  el.playsInline = true;
  el.preload = "auto";
  el.crossOrigin = "anonymous";
  const meta = onceEvent(el, "loadedmetadata");
  el.src = src;
  await meta;
  if (!Number.isFinite(el.duration)) {
    // MediaRecorder-style webm has no duration header; seeking far past the end
    // makes the browser discover it.
    const seeked = onceEvent(el, "seeked");
    el.currentTime = 1e7;
    await seeked;
    await seekVideo(el, 0);
  }
  if (!Number.isFinite(el.duration) || el.duration <= 0) throw new Error(`video has no usable duration: ${src}`);
  return { el, duration: el.duration };
}

/** Branded final-render pair. Uses Canvas 2D only; no GLB or GPU is needed. */
export async function exportRenderComparison(spec: ClipSpec): Promise<Blob> {
  const [images, refImg] = await Promise.all([
    Promise.all(spec.panels.map(async (panel) => {
      if (!panel.renderUrl) throw new Error(`Final render missing for ${panel.label}`);
      const image = await loadImage(panel.renderUrl);
      if (!image || !image.naturalWidth || !image.naturalHeight) throw new Error(`Final render could not be loaded for ${panel.label}`);
      return image;
    })),
    loadReference(spec),
  ]);
  const L = layoutForPanels(spec.panels.length, Boolean(refImg));
  const canvas = document.createElement("canvas");
  canvas.width = L.w; canvas.height = L.h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable");
  fillRect(ctx, { x: 0, y: 0, w: L.w, h: L.h }, MAST_BG);
  drawMasthead(ctx, L);
  drawWatermark(ctx, L);
  drawFrameChrome(ctx, L, spec);
  drawCardCell(ctx, L, spec, refImg);
  L.panels.forEach((panel, i) => {
    drawPanelChrome(ctx, panel, spec.panels[i], true);
    const img = images[i];
    const area = panel.viewport;
    fillRect(ctx, area, "#000");
    const scale = Math.min(area.w / img.naturalWidth, area.h / img.naturalHeight);
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
    ctx.drawImage(img, area.x + (area.w - w) / 2, area.y + (area.h - h) / 2, w, h);
  });
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG encoding failed")), "image/png"));
}

export class ClipExporter {
  private renderer: THREE.WebGLRenderer;
  private env: { texture: THREE.Texture; pmrem: THREE.PMREMGenerator };
  private loader = new GLTFLoader();

  constructor() {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false });
    this.renderer.setPixelRatio(1);
    configurePreviewRenderer(this.renderer);
    // One neutral-IBL environment for the whole batch (shared across every panel
    // scene), disposed with the renderer.
    this.env = buildNeutralEnvironment(this.renderer);
  }

  /**
   * Load both GLBs + hero renders and build the static chrome layers for one
   * clip. Returns a PreparedClip that can encode to either format and must be
   * disposed before the next clip (frees scenes/GLBs/images; the renderer lives
   * on for the batch).
   */
  async prepare(spec: ClipSpec, onProgress: (p: ClipProgress) => void): Promise<PreparedClip> {
    // A panel plays its own animation video only when the spec opts in (the site
    // dialog does not, so its output is unchanged).
    const videoSrcs = spec.panels.map((panel) => (spec.useVideo && panel.videoSrc ? panel.videoSrc : null));
    if (spec.panels.some((panel, i) => !panel.glbSrc && !videoSrcs[i])) throw new Error("A 3D scene is required for GIF/video. Choose Final renders PNG for image-only runs.");
    const L = layoutForPanels(spec.panels.length, Boolean(spec.reference));
    // Every panel shares one viewport size (the layouts are symmetric), but the
    // layout and a reference area change it per clip, so the one WebGL context is
    // resized per clip.
    this.renderer.setSize(L.panels[0].viewport.w, L.panels[0].viewport.h, false);
    onProgress({ phase: "load", ratio: 0 });

    const [videos, panelScenes, images, refImg] = await Promise.all([
      Promise.all(videoSrcs.map((src) => (src ? loadPanelVideo(src) : Promise.resolve(null)))),
      Promise.all(
        spec.panels.map((panel, i) =>
          videoSrcs[i]
            ? Promise.resolve(null)
            : buildPanelScene(this.loader, panel.glbSrc!, L.panels[i].viewport, panel.view ?? null, this.env.texture, spec.framing ?? "subject", spec.zoom ?? 1),
        ),
      ),
      Promise.all(spec.panels.map((panel) => (panel.renderUrl ? loadImage(panel.renderUrl) : Promise.resolve(null)))),
      loadReference(spec),
    ]);
    const durationSec = clipDurationSec(videos.map((v) => v?.duration ?? null));
    onProgress({ phase: "load", ratio: 1 });

    // Static chrome layers, drawn once. `back` = everything behind/around the 3D
    // viewports (header, panel frames, labels, chips, watermark, viewport bg);
    // `front` = the hero insets that overlap the viewport top-right.
    const back = document.createElement("canvas");
    back.width = L.w;
    back.height = L.h;
    const backCtx = back.getContext("2d")!;
    fillRect(backCtx, { x: 0, y: 0, w: L.w, h: L.h }, MAST_BG);
    drawMasthead(backCtx, L);
    drawWatermark(backCtx, L);
    drawFrameChrome(backCtx, L, spec);
    drawCardCell(backCtx, L, spec, refImg);
    L.panels.forEach((p, i) => drawPanelChrome(backCtx, p, spec.panels[i]));

    const front = document.createElement("canvas");
    front.width = L.w;
    front.height = L.h;
    const frontCtx = front.getContext("2d")!;
    L.panels.forEach((p, i) => drawPanelInset(frontCtx, p, images[i]));
    // Caption goes on the FRONT layer: it sits over the viewport, which the 3D
    // render overdraws every frame, so it must be composited after the render.
    L.panels.forEach((p, i) =>
      drawViewCaption(
        frontCtx,
        p,
        videos[i]
          ? `animation · ${Math.round(videos[i]!.duration)}s`
          : panelCaptionText(
              spec.panels[i].view ?? null,
              spec.framing ?? "subject",
              spec.zoom ?? 1,
              panelScenes[i]?.hiddenPlates ?? 0,
            ),
      ),
    );

    // The composition canvas each frame is drawn into.
    const comp = document.createElement("canvas");
    comp.width = L.w;
    comp.height = L.h;
    const ctx = comp.getContext("2d")!;

    const drawFrame = (t: number) => {
      ctx.drawImage(back, 0, 0);
      L.panels.forEach((p, i) => {
        const ps = panelScenes[i];
        const pv = videos[i];
        if (pv) {
          // Authored animation: the run's own video, letterboxed (already seeked).
          fillRect(ctx, p.viewport, "#000");
          const el = pv.el;
          if (el.videoWidth && el.videoHeight) {
            const s = Math.min(p.viewport.w / el.videoWidth, p.viewport.h / el.videoHeight);
            const dw = el.videoWidth * s;
            const dh = el.videoHeight * s;
            ctx.drawImage(el, p.viewport.x + (p.viewport.w - dw) / 2, p.viewport.y + (p.viewport.h - dh) / 2, dw, dh);
          }
        } else if (ps) {
          aimTurntable(ps, t);
          this.renderer.render(ps.scene, ps.camera);
          ctx.drawImage(this.renderer.domElement, p.viewport.x, p.viewport.y, p.viewport.w, p.viewport.h);
        }
      });
      ctx.drawImage(front, 0, 0);
    };

    /** Seek every panel video to clip phase `t` (looping shorter ones). */
    const seekVideos = async (t: number) => {
      await Promise.all(
        videos.map((pv) => (pv ? seekVideo(pv.el, videoTimeAt(t, durationSec, pv.duration)) : null)),
      );
    };

    const frame = async (t: number, format: "jpeg" | "png", quality = 0.92): Promise<string> => {
      await seekVideos(t);
      drawFrame(t);
      return format === "png" ? comp.toDataURL("image/png") : comp.toDataURL("image/jpeg", quality);
    };

    const encode = (format: ClipFormat, prog: (p: ClipProgress) => void): Promise<Blob> =>
      format === "webm" ? this.encodeWebm(comp, drawFrame, prog) : this.encodeGif(comp, drawFrame, prog);

    const dispose = () => {
      for (const pv of videos) {
        if (!pv) continue;
        pv.el.removeAttribute("src");
        pv.el.load();
      }
      for (const ps of panelScenes) {
        if (!ps) continue;
        // Restore the authored materials first, so disposeRoot frees THOSE and
        // not just the wire/solid overrides; then drop the overrides + matcap.
        ps.shading?.set("preview");
        ps.shading?.dispose();
        disposeRoot(ps.gltfRoot);
        ps.scene.clear();
      }
    };

    const snapshot = (t: number): string => {
      drawFrame(t);
      return comp.toDataURL("image/png");
    };

    return { encode, snapshot, frame, durationSec, width: L.w, height: L.h, dispose };
  }

  private async encodeWebm(
    comp: HTMLCanvasElement,
    drawFrame: (t: number) => void,
    onProgress: (p: ClipProgress) => void,
  ): Promise<Blob> {
    const mime = pickWebmMime();
    const stream = comp.captureStream(WEBM_FPS);
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 });
    const chunks: BlobPart[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    const stopped = new Promise<void>((res) => {
      rec.onstop = () => res();
    });

    // Real-time capture over WEBM_DURATION_MS: the stream samples the canvas at
    // WEBM_FPS, so we just keep drawing the turntable across the wall-clock window.
    // Draws are capped to ~60fps and paced by yieldToUI (MessageChannel), so the
    // motion stays smooth even if the tab is backgrounded (where rAF would drop
    // to ~1 Hz and the video would judder).
    const minDrawGap = 1000 / 60;
    drawFrame(0);
    rec.start();
    const start = performance.now();
    let lastDraw = start;
    for (;;) {
      const now = performance.now();
      const elapsed = now - start;
      if (now - lastDraw >= minDrawGap) {
        drawFrame((elapsed / WEBM_DURATION_MS) % 1);
        onProgress({ phase: "encode", ratio: Math.min(elapsed / WEBM_DURATION_MS, 1) });
        lastDraw = now;
      }
      if (elapsed >= WEBM_DURATION_MS) break;
      await yieldToUI();
    }
    rec.stop();
    await stopped;
    return new Blob(chunks, { type: mime });
  }

  private async encodeGif(
    comp: HTMLCanvasElement,
    drawFrame: (t: number) => void,
    onProgress: (p: ClipProgress) => void,
  ): Promise<Blob> {
    const frames = Math.round((GIF_DURATION_MS / 1000) * GIF_FPS);
    const delay = Math.round(1000 / GIF_FPS);
    // Full-resolution GIF (1080×1920, no downscale). Copy each composited frame
    // into a CPU-backed read canvas so getImageData is fast, leaving `comp`
    // GPU-backed for the per-frame drawImage.
    const read = document.createElement("canvas");
    const { width, height } = comp; // the layout's own size, not a constant
    read.width = width;
    read.height = height;
    const rctx = read.getContext("2d", { willReadFrequently: true })!;
    const gif = GIFEncoder();

    for (let i = 0; i < frames; i++) {
      const t = i / frames; // full loop across N frames → seamless
      drawFrame(t);
      rctx.drawImage(comp, 0, 0);
      const { data } = rctx.getImageData(0, 0, width, height);
      const palette = quantize(data, 256);
      const index = applyPalette(data, palette);
      gif.writeFrame(index, width, height, { palette, delay });
      onProgress({ phase: "encode", ratio: (i + 1) / frames });
      await yieldToUI(); // let the progress UI paint; the main thread breathes
    }
    gif.finish();
    // Copy into a fresh ArrayBuffer-backed view so the Blob part type is exact.
    return new Blob([new Uint8Array(gif.bytes())], { type: "image/gif" });
  }

  /** Free the shared WebGL context. Call once the whole batch is done. */
  dispose(): void {
    this.env.texture.dispose();
    this.env.pmrem.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}

/** Trigger a browser download for a produced clip blob. */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
