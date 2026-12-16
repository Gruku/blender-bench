// User intent: pin when the splat may turn by itself (after ~6 s of no input, once revealed) and every case where it must not.
import { describe, expect, it } from "vitest";
import { IDLE_ROTATE_AFTER_MS, IDLE_ROTATE_DEG_PER_S, shouldAutoRotate, type IdleContext } from "./splatIdle";

const ok: IdleContext = { enabled: true, revealed: true, fly: false, tabHidden: false, reducedMotion: false };

describe("idle auto-rotate decision", () => {
  it("is a slow turn that starts after about six seconds", () => {
    expect(IDLE_ROTATE_AFTER_MS).toBe(6000);
    expect(IDLE_ROTATE_DEG_PER_S).toBeGreaterThan(0);
    expect(IDLE_ROTATE_DEG_PER_S).toBeLessThanOrEqual(10);
  });
  it("waits for the idle time since the last input, and restarts when new input arrives", () => {
    expect(shouldAutoRotate(ok, 0, IDLE_ROTATE_AFTER_MS - 1)).toBe(false);
    expect(shouldAutoRotate(ok, 0, IDLE_ROTATE_AFTER_MS)).toBe(true);
    // Input at t=5000 pushes the start to 11000.
    expect(shouldAutoRotate(ok, 5000, 10000)).toBe(false);
    expect(shouldAutoRotate(ok, 5000, 5000 + IDLE_ROTATE_AFTER_MS)).toBe(true);
  });
  it("never turns while it is switched off, still revealing, flying, in a hidden tab, or for reduced motion", () => {
    const late = 1e6;
    expect(shouldAutoRotate({ ...ok, enabled: false }, 0, late)).toBe(false);
    expect(shouldAutoRotate({ ...ok, revealed: false }, 0, late)).toBe(false);
    expect(shouldAutoRotate({ ...ok, fly: true }, 0, late)).toBe(false);
    expect(shouldAutoRotate({ ...ok, tabHidden: true }, 0, late)).toBe(false);
    expect(shouldAutoRotate({ ...ok, reducedMotion: true }, 0, late)).toBe(false);
  });
});
