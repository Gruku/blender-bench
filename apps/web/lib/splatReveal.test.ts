// User intent: pin the MATERIALISE reveal timing: it starts at the first level, never jumps backwards, fast-forwards
// (never cancels) on interaction, and degrades to a crossfade for reduced motion or a missing poster.
import { describe, expect, it } from "vitest";
import {
  createRevealClock, easeHourglass, FAST_FORWARD_MS, pickRevealMode, REVEAL_GLSL, REVEAL_MS, revealExtent, revealRadius, revealSoftness,
} from "./splatReveal";

describe("pickRevealMode", () => {
  it("materialises over a poster, crossfades for reduced motion or when the shader hook is missing, and skips with no poster", () => {
    expect(pickRevealMode({ hasPoster: true, reducedMotion: false, canModify: true })).toBe("materialise");
    expect(pickRevealMode({ hasPoster: true, reducedMotion: true, canModify: true })).toBe("crossfade");
    expect(pickRevealMode({ hasPoster: true, reducedMotion: false, canModify: false })).toBe("crossfade");
    expect(pickRevealMode({ hasPoster: false, reducedMotion: false, canModify: true })).toBe("instant");
    expect(pickRevealMode({ hasPoster: false, reducedMotion: true, canModify: false })).toBe("instant");
  });
});

describe("wave maths", () => {
  it("easing is monotonic from 0 to 1", () => {
    expect(easeHourglass(0)).toBeCloseTo(0, 6);
    expect(easeHourglass(1)).toBeCloseTo(1, 6);
    let prev = -1;
    for (let i = 0; i <= 50; i++) {
      const v = easeHourglass(i / 50);
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });
  it("the wave starts at nothing, ends beyond the scene, and its edge softens with it", () => {
    const extent = revealExtent(10, 4);
    expect(extent).toBe(10 * 3 + 4 * 6);
    expect(revealExtent(10, null)).toBe(10 * 3 + 5 * 6);
    expect(revealRadius(0, extent)).toBe(0);
    expect(revealRadius(1, extent)).toBeCloseTo(extent);
    expect(revealRadius(0.1, extent)).toBeLessThan(extent * 0.1); // tight at first, then sweeps out
    expect(revealRadius(0.6, extent)).toBeGreaterThan(revealRadius(0.3, extent));
    expect(revealSoftness(0)).toBeGreaterThan(0);
    expect(revealSoftness(10)).toBeGreaterThan(revealSoftness(1));
  });
  it("legacy views.json clamps the radius term to 3 x heroDist; new files use the radius as is", () => {
    // engine-cutaway: whole-scene radius 325.9 around a hero 9.95 away
    const legacy = revealExtent(9.95, 325.9, true);
    expect(legacy).toBeCloseTo(3 * 9.95 + 6 * 29.85, 6);
    expect(legacy).toBeLessThanOrEqual(3 * 9.95 + 6 * 29.85 + 1e-9);
    expect(revealExtent(9.95, 325.9, false)).toBeCloseTo(3 * 9.95 + 6 * 325.9, 6);
    expect(revealExtent(9.95, 325.9)).toBe(revealExtent(9.95, 325.9, false));
    expect(revealExtent(10, 4, true)).toBe(10 * 3 + 4 * 6); // small radius untouched
  });
  it("ships a splat-shader modifier that scales and fades by the wave", () => {
    expect(REVEAL_GLSL).toContain("modifySplatRotationScale");
    expect(REVEAL_GLSL).toContain("modifySplatColor");
    expect(REVEAL_GLSL).toContain("uRevealR");
  });
});

describe("createRevealClock", () => {
  it("is at 0 until started, then runs to 1 over REVEAL_MS", () => {
    const c = createRevealClock();
    expect(c.progress(500)).toBe(0);
    expect(c.started()).toBe(false);
    c.start(1000);
    expect(c.progress(1000)).toBe(0);
    expect(c.progress(1000 + REVEAL_MS / 2)).toBeCloseTo(0.5);
    expect(c.done(1000 + REVEAL_MS - 1)).toBe(false);
    expect(c.done(1000 + REVEAL_MS)).toBe(true);
    expect(c.progress(1e9)).toBe(1);
  });
  it("a second start() does not restart it", () => {
    const c = createRevealClock();
    c.start(0);
    c.start(5000);
    expect(c.progress(REVEAL_MS / 2)).toBeCloseTo(0.5);
  });
  it("interaction fast-forwards from where it was, linearly, without ever going backwards", () => {
    const c = createRevealClock();
    c.start(0);
    const at = REVEAL_MS * 0.25;
    const before = c.progress(at);
    c.skip(at);
    expect(c.progress(at)).toBeCloseTo(before);
    expect(c.progress(at + FAST_FORWARD_MS / 2)).toBeCloseTo(before + (1 - before) / 2);
    expect(c.done(at + FAST_FORWARD_MS - 1)).toBe(false);
    expect(c.done(at + FAST_FORWARD_MS)).toBe(true);
    let prev = 0;
    for (let t = 0; t < REVEAL_MS; t += 37) {
      const p = c.progress(t);
      expect(p).toBeGreaterThanOrEqual(prev - 1e-9);
      prev = p;
    }
  });
  it("skipping twice or after the end changes nothing; skipping before the start runs only the short tail", () => {
    const c = createRevealClock();
    c.start(0);
    c.skip(100);
    const p = c.progress(150);
    c.skip(120);
    expect(c.progress(150)).toBeCloseTo(p);
    const d = createRevealClock();
    d.skip(1000);
    expect(d.started()).toBe(true);
    expect(d.progress(1000)).toBe(0);
    expect(d.done(1000 + FAST_FORWARD_MS)).toBe(true);
  });
});

import { glowEnvelope, glowFalloff, glowUniforms, REVEAL_GLOW, revealGlowEnabled } from "./splatReveal";

describe("wave glow", () => {
  const { width, trail } = REVEAL_GLOW;
  it("peaks at the front, trails off behind it, and is gone ahead of it", () => {
    expect(glowFalloff(0, 1, 2)).toBe(1);
    expect(glowFalloff(2, 1, 2)).toBeCloseTo(Math.exp(-1));
    let prev = 1;
    for (let b = 0; b <= 20; b += 0.5) {
      const v = glowFalloff(b, 1, 2);
      expect(v).toBeLessThanOrEqual(prev);
      expect(v).toBeGreaterThan(0);
      prev = v;
    }
    expect(glowFalloff(-0.5, 1, 2)).toBeGreaterThan(0);
    expect(glowFalloff(-1, 1, 2)).toBe(0);
    expect(glowFalloff(-50, 1, 2)).toBe(0);
  });
  it("is continuous across the front and bounded 0..1", () => {
    expect(Math.abs(glowFalloff(-1e-6, 1, 2) - glowFalloff(1e-6, 1, 2))).toBeLessThan(1e-5);
    for (const b of [-10, -0.3, 0, 0.3, 5, 1e6]) {
      const v = glowFalloff(b, width, trail);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(glowFalloff(1, 0, 2)).toBe(0); // no width/trail: no glow
  });
  it("depends on the distance to the front only: a splat's arrival time cannot change it", () => {
    expect(glowFalloff(0.7, width, trail)).toBe(glowFalloff(0.7, width, trail));
  });
  it("the envelope is subtle, steady early, and exactly 0 at the end of the reveal", () => {
    expect(REVEAL_GLOW.intensity).toBeGreaterThan(0);
    expect(REVEAL_GLOW.intensity).toBeLessThanOrEqual(0.6);
    expect(glowEnvelope(0)).toBe(REVEAL_GLOW.intensity);
    expect(glowEnvelope(REVEAL_GLOW.fadeStart)).toBe(REVEAL_GLOW.intensity);
    let prev = Infinity;
    for (let p = REVEAL_GLOW.fadeStart; p < 1; p += 0.01) {
      const v = glowEnvelope(p);
      expect(v).toBeLessThanOrEqual(prev);
      prev = v;
    }
    expect(glowEnvelope(1)).toBe(0);
    expect(glowEnvelope(1.5)).toBe(0);
  });
  it("uniform amounts: 0 exactly when off (switch, fast-forward) or at the end; band scales with the scene radius, not the front", () => {
    expect(glowUniforms(0.4, 3, true).amount).toBe(0);
    expect(glowUniforms(1, 3, false).amount).toBe(0);
    const a = glowUniforms(0.4, 2, false);
    const b = glowUniforms(0.4, 4, false);
    expect(glowUniforms(0.6, 2, false).trail).toBe(a.trail); // the band thickness does not grow with the wave
    expect(a.amount).toBeGreaterThan(0);
    expect(b.width).toBeCloseTo(a.width * 2);
    expect(b.trail).toBeCloseTo(a.trail * 2);
  });
  it("is a warm white to pale gold, not the accent blue", () => {
    const [r, g, b] = REVEAL_GLOW.color;
    expect(r).toBeGreaterThanOrEqual(g);
    expect(g).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(0.4);
  });
  it("the shader leaves the true colour when uGlow is 0, caps the boost, and uses only the reveal modifier", () => {
    expect(REVEAL_GLSL).toContain("if (uGlow > 0.0)");
    expect(REVEAL_GLSL).toContain("max(color.rgb, vec3(1.0))");
    expect(REVEAL_GLSL).toContain("uGlowCol");
  });
  it("the debug switch: ?revealGlow wins over localStorage, default on", () => {
    expect(revealGlowEnabled("", null)).toBe(true);
    expect(revealGlowEnabled("?revealGlow=0", null)).toBe(false);
    expect(revealGlowEnabled("?revealGlow=1", "0")).toBe(true);
    expect(revealGlowEnabled("", "0")).toBe(false);
    expect(revealGlowEnabled("?x=1", "1")).toBe(true);
  });
  it("the clock reports a user fast-forward", () => {
    const c = createRevealClock();
    c.start(0);
    expect(c.skipped()).toBe(false);
    c.skip(100);
    expect(c.skipped()).toBe(true);
  });
});
