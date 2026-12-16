// User intent: the SPLAT view opens on the run's hero image and, the moment the first splat level is drawn, the splat
// MATERIALISES over it: it grows outward from the subject (a radial wave in the splat shader) while the rest of the
// levels stream in. Reduced motion gets a short crossfade instead. Interaction must never break the reveal, so it
// fast-forwards to the end instead of cancelling. Pure timing + maths here; splatEngine.ts applies them.

export type RevealMode = "materialise" | "crossfade" | "instant";

/** Classic wave duration (ms) and the fast-forward time shared by both wave styles. */
export const REVEAL_MS = 1600;
export const FAST_FORWARD_MS = 250;
/** Reduced motion: opacity crossfade of the canvas over the poster. */
export const CROSSFADE_MS = 200;

/** No poster means nothing to reveal over; reduced motion crossfades; otherwise the wave. */
export function pickRevealMode(o: { hasPoster: boolean; reducedMotion: boolean; canModify: boolean }): RevealMode {
  if (!o.hasPoster) return "instant";
  return o.reducedMotion || !o.canModify ? "crossfade" : "materialise";
}

/**
 * The glow that rides the wave front, in the splats themselves (the same work-buffer modifier, no extra pass): splats at
 * the advancing front get a warm emissive boost and tint that fades to their true colour behind it over a short trail.
 * Every tunable is here, in one place. `width` and `trail` are fractions of the scene's radius (a fixed band thickness, so
 * the glow stays a ring at the front instead of washing over everything once the front is large), and the band is laid
 * out from the wave radius, never from the time a splat arrived.
 * Not the UI accent: the accent means selection, not data.
 */
export const REVEAL_GLOW = {
  /** Peak strength of the tint + boost at the front, 0..1 (0 = off). */
  intensity: 0.5,
  /** Reach of the glow ahead of the front's centre, as a fraction of the scene radius (mostly hidden: those splats are still faint). */
  width: 0.05,
  /** How far behind the front the glow takes to fade to the true colour (e-folding length), as a fraction of the scene radius. */
  trail: 0.2,
  /** Soft warm white to pale gold, linear RGB. */
  color: [1.0, 0.88, 0.62] as readonly [number, number, number],
  /** Share of the wave's clock after which the whole glow eases out, so it is gone before the front leaves the scene. */
  fadeStart: 0.72,
} as const;

export type RevealGlowCfg = { intensity: number; width: number; trail: number; fadeStart: number };

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Glow strength (0..1) of a splat that is `behind` world units behind the wave front (negative = ahead of it). The JS twin of
 * the shader's glowK, kept pure so the shape is tested.
 */
export function glowFalloff(behind: number, width: number, trail: number): number {
  if (!(width > 0) || !(trail > 0)) return 0;
  return behind < 0 ? 1 - smooth(0, width, -behind) : Math.exp(-behind / trail);
}

/** Whole-glow strength at clock progress p: the configured intensity, easing to exactly 0 by p = 1. */
export function glowEnvelope(p: number, cfg: Pick<RevealGlowCfg, "intensity" | "fadeStart"> = REVEAL_GLOW): number {
  if (!(p < 1)) return 0;
  return Math.max(0, cfg.intensity) * (1 - smooth(cfg.fadeStart, 1, Math.max(0, p)));
}

/**
 * The three glow uniforms for this frame. `off` (switched off, reduced motion handled by the mode, or the reveal was
 * fast-forwarded by the user) gives amount 0, which the shader turns into the exact original colour.
 */
export function glowUniforms(p: number, sceneRadius: number, off: boolean, cfg: RevealGlowCfg = REVEAL_GLOW) {
  return { amount: off ? 0 : glowEnvelope(p, cfg), width: cfg.width * sceneRadius, trail: cfg.trail * sceneRadius };
}

/**
 * Debug switch to compare the reveal with and without the glow: `?revealGlow=0` / `=1` wins, else localStorage
 * `bench.revealGlow` ("0" / "1"), else on.
 */
export function revealGlowEnabled(search: string, stored: string | null): boolean {
  const q = new URLSearchParams(search).get("revealGlow");
  const v = q ?? stored;
  return !(v === "0" || v === "off" || v === "false");
}

/** Wave radius (world units) at eased progress k in 0..1, for a scene whose hero sits `heroDist` away. */
export function revealExtent(heroDist: number, frameRadius: number | null, legacy = false): number {
  // Legacy views.json: "radius" was the robust whole-scene bound, which can dwarf the subject (one scene: 326 vs a hero
  // distance of 10), so the wave would spend its whole clock outside the subject. New files carry the importance radius.
  const r = frameRadius ?? 5;
  return heroDist * 3 + (legacy ? Math.min(r, heroDist * 3) : r) * 6;
}
/** cubic-bezier(0.4, 0, 0.2, 1), the design system's "hourglass" easing, as a function of time fraction x in 0..1. */
export function easeHourglass(x: number): number {
  const [x1, y1, x2, y2] = [0.4, 0, 0.2, 1];
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const X = (t: number) => ((ax * t + bx) * t + cx) * t;
  const dX = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  const target = Math.max(0, Math.min(1, x));
  let t = target;
  for (let i = 0; i < 6; i++) {
    const d = dX(t);
    if (Math.abs(d) < 1e-6) break;
    t -= (X(t) - target) / d;
  }
  t = Math.max(0, Math.min(1, t));
  return ((ay * t + by) * t + cy) * t;
}
/** Wave radius at clock progress `p` (0..1): eased, then a power curve so the wave starts tight and sweeps out. */
export const revealRadius = (p: number, extent: number) => extent * Math.pow(easeHourglass(p), 2.2);
export const revealSoftness = (r: number) => 0.35 * r + 0.05;

/**
 * Progress clock. `progress(now)` runs 0 -> 1 over REVEAL_MS from start(); skip() (user interaction) finishes the
 * remainder linearly in FAST_FORWARD_MS from wherever it was, so the wave never jumps backwards or freezes.
 */
export function createRevealClock(duration = REVEAL_MS) {
  let startAt: number | null = null;
  let skipAt: number | null = null;
  let skipFrom = 0;
  const raw = (now: number) => (startAt === null ? 0 : Math.max(0, Math.min(1, (now - startAt) / duration)));
  const progress = (now: number): number => {
    if (startAt === null) return 0;
    if (skipAt === null) return raw(now);
    return skipFrom + (1 - skipFrom) * Math.max(0, Math.min(1, (now - skipAt) / FAST_FORWARD_MS));
  };
  return {
    start(now: number) {
      if (startAt === null) startAt = now;
    },
    skip(now: number) {
      if (skipAt !== null) return;
      if (startAt === null) startAt = now; // grabbed before the first level: the reveal runs only the short tail
      skipFrom = raw(now);
      skipAt = now;
    },
    started: () => startAt !== null,
    /** The user grabbed the camera: the rest of the reveal is a short fast-forward. */
    skipped: () => skipAt !== null,
    progress,
    done: (now: number) => startAt !== null && progress(now) >= 1,
  };
}

/**
 * The splat-shader modifier: scales splats to nothing and fades them beyond a growing sphere around the subject, and
 * lays the glow on the splats at the front. The glow depends only on the splat's distance to the front (not on when it
 * arrived), is capped at max(its own colour, 1) so it cannot blow out, and is skipped outright when uGlow is 0.
 */
export const REVEAL_GLSL = [
  "uniform float uRevealR;",
  "uniform float uRevealSoft;",
  "uniform vec3 uRevealO;",
  "uniform float uGlow;",
  "uniform float uSweepR;",
  "uniform float uGlowW;",
  "uniform float uGlowT;",
  "uniform vec3 uGlowCol;",
  "float revealK(vec3 c) { return 1.0 - smoothstep(uRevealR - uRevealSoft, uRevealR, distance(c, uRevealO)); }",
  "float glowK(vec3 c) {",
  "  float front = uSweepR >= 0.0 ? uSweepR : uRevealR - 0.5 * uRevealSoft;",
  "  float behind = front - distance(c, uRevealO);",
  "  if (behind < 0.0) return 1.0 - smoothstep(0.0, max(uGlowW, 1e-5), -behind);",
  "  return exp(-behind / max(uGlowT, 1e-5));",
  "}",
  "void modifySplatCenter(inout vec3 center) {}",
  "void modifySplatRotationScale(vec3 originalCenter, vec3 modifiedCenter, inout vec4 rotation, inout vec3 scale) { scale *= max(revealK(originalCenter), 0.0001); }",
  "void modifySplatColor(vec3 center, inout vec4 color) {",
  "  color.a *= revealK(center);",
  "  if (uGlow > 0.0) {",
  "    float g = uGlow * glowK(center);",
  "    vec3 lit = mix(color.rgb, uGlowCol, 0.4 * g) + uGlowCol * (0.3 * g);",
  "    color.rgb = min(lit, max(color.rgb, vec3(1.0)));",
  "  }",
  "}",
].join("\n");
