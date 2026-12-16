// User intent: the camera's fov must follow the docked inspector and return exactly when it closes, even after a camera reset.
import { describe, expect, it } from "vitest";
import { createFovFraming, widenFov } from "./fovFraming";

const full = 2; // pane aspect
const docked = 1; // canvas aspect with the side inspector open

describe("fov framing", () => {
  it("widening keeps the horizontal extent", () => {
    const wide = widenFov(40, full, docked);
    expect(wide).toBeGreaterThan(40);
    const h = (fov: number, aspect: number) => Math.tan((fov * Math.PI) / 360) * aspect;
    expect(h(wide, docked)).toBeCloseTo(h(40, full), 6);
  });
  it("open then close returns to the original fov", () => {
    const f = createFovFraming();
    const open = f.apply(40, full, docked);
    expect(open).toBeCloseTo(widenFov(40, full, docked), 6);
    expect(f.apply(open, full, full)).toBeCloseTo(40, 6);
  });
  it("open, Numpad0 (camera set to its own fov), close returns to the right fov and the docked view is not cropped", () => {
    const f = createFovFraming();
    const own = 40; // the contestant camera's unscaled fov
    let fov = f.apply(own, full, docked);
    // Numpad0: fov set to the unscaled model fov, the framing forgets what it applied, then the canvas is re-framed
    fov = own;
    f.reset();
    fov = f.apply(fov, full, docked);
    expect(fov).toBeCloseTo(widenFov(own, full, docked), 6);
    // close the inspector
    fov = f.apply(fov, full, full);
    expect(fov).toBeCloseTo(own, 6);
  });
  it("without the reset a Numpad0 while docked would stay cropped and zoom in on close (the bug this guards)", () => {
    const f = createFovFraming();
    let fov = f.apply(40, full, docked);
    fov = 40; // Numpad0 sets the raw fov but the framing still believes the scale is applied
    fov = f.apply(fov, full, docked);
    expect(fov).toBeCloseTo(40, 6); // cropped: not widened
    expect(f.apply(fov, full, full)).toBeLessThan(40); // and zoomed in after closing
  });
  it("a hero-fitted fov counts as already scaled for its canvas", () => {
    const f = createFovFraming();
    f.markApplied(full, docked);
    expect(f.apply(55, full, full)).toBeLessThan(55);
  });
});
