// User intent: guard the hero-camera reader and viewport fit so 3D opens on the hero framing.
import { describe, it, expect } from "vitest";
import { parseHeroCamera, fitFovToViewport, fitOrthoHalfHeight, lensShiftOffsetPx, clampClip, orthoEquivalentFov } from "./heroCamera";

const good = {
  source: "model", position: [1, 2, 3], quaternion: [0, 0, 0, 1], fov_y_deg: 40,
  aspect: 1, clip_start: 0.1, clip_end: 400,
};

describe("parseHeroCamera", () => {
  it("reads a valid sidecar", () => {
    expect(parseHeroCamera(good)).toMatchObject({ source: "model", fovY: 40, near: 0.1, far: 400 });
  });
  it("rejects ortho (null fov), bad shapes and zero quaternions", () => {
    expect(parseHeroCamera({ ...good, fov_y_deg: null })).toBeNull();
    expect(parseHeroCamera({ ...good, position: [1, 2] })).toBeNull();
    expect(parseHeroCamera({ ...good, quaternion: [0, 0, 0, 0] })).toBeNull();
    expect(parseHeroCamera(null)).toBeNull();
  });
});

describe("fitFovToViewport", () => {
  it("keeps vertical fov when the viewport is wider than the hero", () => {
    expect(fitFovToViewport({ fovY: 40, aspect: 1 }, 1.6)).toBe(40);
    expect(fitFovToViewport({ fovY: 40, aspect: 1 }, 1)).toBe(40);
  });
  it("widens vertical fov so the hero width fits a narrower viewport", () => {
    const f = fitFovToViewport({ fovY: 40, aspect: 1 }, 0.5);
    // horizontal half-extent preserved: tan(f/2) * 0.5 == tan(20deg) * 1
    expect(Math.tan((f * Math.PI) / 360) * 0.5).toBeCloseTo(Math.tan((20 * Math.PI) / 180), 6);
    expect(f).toBeGreaterThan(40);
  });
});

describe("lensShiftOffsetPx", () => {
  const cam = { aspect: 1, shiftX: 0.1, shiftY: 0.2, sensorFit: "AUTO" as const };
  it("is zero without shift", () => {
    expect(lensShiftOffsetPx({ ...cam, shiftX: 0, shiftY: 0 }, 800, 400)).toEqual({ x: 0, y: 0 });
  });
  it("scales by the hero frame fit dimension, y flipped", () => {
    // wide viewport: hero frame is 400x400, AUTO fit = 400
    expect(lensShiftOffsetPx(cam, 800, 400)).toEqual({ x: 40, y: -80 });
    // narrow viewport: hero frame is 300x300
    expect(lensShiftOffsetPx(cam, 300, 600)).toEqual({ x: 30, y: -60 });
  });
  it("honors explicit sensor fit on a non-square hero", () => {
    const wide = { aspect: 2, shiftX: 0.1, shiftY: 0, sensorFit: "VERTICAL" as const };
    expect(lensShiftOffsetPx(wide, 800, 400).x).toBeCloseTo(0.1 * 400); // frame 800x400, vertical fit = 400
  });
});

describe("clampClip", () => {
  it("keeps sane values and clamps extremes", () => {
    expect(clampClip({ near: 0.1, far: 400 }, 10)).toEqual({ near: 0.1, far: 400 });
    expect(clampClip({ near: 1e-9, far: 1e9 }, 10)).toEqual({ near: 10 / 10000, far: 10000 });
    expect(clampClip({ near: 50, far: 1 }, 10)).toEqual({ near: 1, far: 100 });
  });
});

describe("orthographic hero cameras (splat viewer opt-in)", () => {
  const ortho = { ...good, type: "ORTHO", fov_y_deg: null, ortho_half_height: 5.245, aspect: 0.8 };
  it("stays rejected for the GLB viewer, which cannot show one", () => {
    expect(parseHeroCamera(ortho)).toBeNull();
  });
  it("is read with allowOrtho: half height from ymag, or from ortho_scale by sensor fit", () => {
    expect(parseHeroCamera(ortho, { allowOrtho: true })).toMatchObject({ orthoHalfHeight: 5.245, aspect: 0.8 });
    const scale = { ...good, type: "ORTHO", fov_y_deg: null, ortho_scale: 12 };
    // AUTO: ortho_scale spans the larger side. Landscape: width 12 -> half height 12 / 2 / 2 = 3.
    expect(parseHeroCamera({ ...scale, aspect: 2 }, { allowOrtho: true })!.orthoHalfHeight).toBeCloseTo(3);
    // Portrait: height is the larger side -> half height 6.
    expect(parseHeroCamera({ ...scale, aspect: 0.5 }, { allowOrtho: true })!.orthoHalfHeight).toBeCloseTo(6);
    expect(parseHeroCamera({ ...scale, aspect: 2, sensor_fit: "VERTICAL" }, { allowOrtho: true })!.orthoHalfHeight).toBeCloseTo(6);
    expect(parseHeroCamera({ ...scale, aspect: 0.5, sensor_fit: "HORIZONTAL" }, { allowOrtho: true })!.orthoHalfHeight).toBeCloseTo(12);
  });
  it("rejects an orthographic record with no size at all, and never sets orthoHalfHeight for perspective", () => {
    expect(parseHeroCamera({ ...good, type: "ORTHO", fov_y_deg: null }, { allowOrtho: true })).toBeNull();
    expect(parseHeroCamera(good, { allowOrtho: true })!.orthoHalfHeight).toBeUndefined();
  });
  it("fits the half height to a narrower viewport like fitFovToViewport, and has a same-size perspective at the pivot", () => {
    const cam = { orthoHalfHeight: 5, aspect: 1 };
    expect(fitOrthoHalfHeight(cam, 1.5)).toBe(5);
    expect(fitOrthoHalfHeight(cam, 0.5)).toBeCloseTo(10);
    expect(orthoEquivalentFov(5, 5)).toBeCloseTo(90);
    // The equivalent perspective sees exactly the ortho height at the pivot distance.
    const fov = orthoEquivalentFov(5.245, 12);
    expect(12 * Math.tan((fov * Math.PI) / 360)).toBeCloseTo(5.245);
  });
});
