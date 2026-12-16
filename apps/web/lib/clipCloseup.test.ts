import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { closeupRig, panelCaptionText } from "./clipExport";

/**
 * User intent: exported clips must read as close-ups of the model, the way the
 * site's 3D preview does — not as a wide shot of the set the model was posed in.
 * These pin the two halves of that: the camera distance is SOLVED from the panel's
 * FOV so the subject fills the frame, and any crop past that is stated on the
 * frames rather than applied silently.
 */
describe("closeupRig", () => {
  const ASPECT = 1.0;
  const FOV = 45;
  const dist = (r: { radius: number; elevation: number }) => Math.hypot(r.radius, r.elevation);
  const box = (x: number, y: number, z: number) =>
    new THREE.Box3(new THREE.Vector3(-x / 2, -y / 2, -z / 2), new THREE.Vector3(x / 2, y / 2, z / 2));

  it("fits the subject in the panel with a little margin, not a lot", () => {
    // A 2x2x2 box: the widest silhouette an orbit can present is its horizontal
    // diagonal (2*sqrt(2)/2 ≈ 1.414 half-width), which needs d ≈ 1.414/tan(22.5°)
    // ≈ 3.41 to fit. Anything much beyond that is dead grey around the model.
    const d = dist(closeupRig(box(2, 2, 2), ASPECT, FOV, 1));
    const needed = (Math.sqrt(2) * 1) / Math.tan((22.5 * Math.PI) / 180);
    expect(d).toBeGreaterThanOrEqual(needed);
    expect(d).toBeLessThan(needed * 1.25);
  });

  it("never clips the model mid-orbit: fits the diagonal, not the near side", () => {
    // A long thin slab presents its 10-unit diagonal at some azimuth even though
    // it is only 1 deep. Fitting the near face would swing the ends out of frame.
    const d = dist(closeupRig(box(10, 1, 1), ASPECT, FOV, 1));
    const halfDiag = Math.hypot(10, 1) / 2;
    expect(d).toBeGreaterThan(halfDiag / Math.tan((22.5 * Math.PI) / 180));
  });

  it("zoom halves the distance at 2x — a crop, deliberately", () => {
    const one = dist(closeupRig(box(4, 3, 4), ASPECT, FOV, 1));
    const two = dist(closeupRig(box(4, 3, 4), ASPECT, FOV, 2));
    expect(two).toBeCloseTo(one / 2, 6);
  });

  it("orbits the subject's centre, at a three-quarter elevation", () => {
    const rig = closeupRig(new THREE.Box3(new THREE.Vector3(4, 0, 4), new THREE.Vector3(6, 2, 6)), ASPECT, FOV, 1);
    expect(rig.center.toArray()).toEqual([5, 1, 5]);
    const elevDeg = (Math.atan2(rig.elevation, rig.radius) * 180) / Math.PI;
    expect(elevDeg).toBeGreaterThan(10);
    expect(elevDeg).toBeLessThan(45);
  });

  it("survives a degenerate (zero-size) scene without dividing by zero", () => {
    const rig = closeupRig(new THREE.Box3(new THREE.Vector3(), new THREE.Vector3()), ASPECT, FOV, 1);
    expect(Number.isFinite(rig.radius)).toBe(true);
    expect(rig.radius).toBeGreaterThan(0);
  });

  it("a wider panel lets the camera come closer", () => {
    const square = dist(closeupRig(box(4, 1, 4), 1, FOV, 1));
    const wide = dist(closeupRig(box(4, 1, 4), 2, FOV, 1));
    expect(wide).toBeLessThan(square);
  });
});

describe("panelCaptionText", () => {
  it("says nothing when the close-up changed nothing about the scene", () => {
    expect(panelCaptionText(null, "subject", 1, 0)).toBeNull();
  });

  it("states a close-up, because a crop hides what is outside it", () => {
    expect(panelCaptionText(null, "subject", 1.5, 0)).toBe("close-up 1.5× · PREVIEW");
    expect(panelCaptionText(null, "subject", 2, 0)).toBe("close-up 2× · PREVIEW");
  });

  it("states hidden backdrops even at 1x — geometry never disappears silently", () => {
    expect(panelCaptionText(null, "subject", 1, 1)).toBe("backdrop hidden · PREVIEW");
    expect(panelCaptionText(null, "subject", 1, 2)).toBe("2 backdrops hidden · PREVIEW");
    expect(panelCaptionText(null, "subject", 1.5, 2)).toBe("close-up 1.5× · 2 backdrops hidden · PREVIEW");
  });

  it("leaves harness-turntable framing uncaptioned (nothing is hidden or cropped)", () => {
    expect(panelCaptionText(null, "turntable", 2, 0)).toBeNull();
  });

  it("a preserved view still wins and reports its own parameters", () => {
    const caption = panelCaptionText(
      {
        pose: { azimuth: 0, polar: Math.PI / 2, radiusRatio: 1, targetOffset: { x: 0, y: 0, z: 0 } },
        mode: "preview",
      },
      "subject",
      2,
    );
    expect(caption).toContain("az 0°");
    expect(caption).not.toContain("close-up");
  });
});
