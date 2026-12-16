import { describe, expect, it } from "vitest";
import { createRevealClock, FAST_FORWARD_MS } from "./splatReveal";
import { SHOWCASE_MS, showcaseFrame, detailWave } from "./showcaseReveal";

describe("showcase reveal", () => {
  it("repeats faint loading waves, then plays one brighter final sweep", () => {
    const loading = detailWave(1300, null, 10)!;
    expect(detailWave(3900, null, 10)).toEqual(loading);
    expect(loading.amount).toBeCloseTo(0.16);
    expect(detailWave(2600, null, 10)?.amount).toBe(0);
    const final = detailWave(3900, 775, 10)!;
    expect(final.amount).toBeCloseTo(0.8);
    expect(final.radius).toBeCloseTo(loading.radius);
    expect(detailWave(7000, 1550, 10)).toBeNull();
    expect(detailWave(20000, 12000, 10)).toBeNull();
  });
  it("handles a cached scene and scales the finish to the hero distance", () => {
    expect(detailWave(0, 0, 12)?.amount).toBe(0);
    expect(detailWave(800, 800, 12)!.radius).toBeCloseTo(2 * detailWave(800, 800, 6)!.radius);
  });
  it("keeps the glow on the subject even with a huge background", () => {
    const at = showcaseFrame(0.32 / 0.55, 10, 500);
    expect(at.radius).toBeCloseTo(2.44);
    expect(at.amount).toBeCloseTo(0.8);
    expect(at.width).toBeCloseTo(0.26);
    expect(at.trail).toBeCloseTo(0.8);
    expect(at.poster).toBeCloseTo(0.24);
  });
  it("sweeps outwards and leaves the final colours untouched", () => {
    let before = showcaseFrame(0, 10, 50);
    expect(before.poster).toBe(1);
    for (let i = 1; i <= 100; i++) {
      const current = showcaseFrame(i / 100, 10, 50);
      expect(current.radius).toBeGreaterThanOrEqual(before.radius);
      expect(current.poster).toBeLessThanOrEqual(before.poster);
      before = current;
    }
    expect(before.radius).toBeCloseTo(50);
    expect(before.amount).toBe(0);
    expect(before.poster).toBe(0);
  });
  it("finishes promptly if the viewer takes control", () => {
    const clock = createRevealClock(SHOWCASE_MS);
    clock.start(0);
    clock.skip(1300);
    expect(clock.progress(1300)).toBeCloseTo(0.5);
    expect(clock.done(1300 + FAST_FORWARD_MS)).toBe(true);
  });
});
