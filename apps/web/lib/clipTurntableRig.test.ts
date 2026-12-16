import { describe, it, expect } from "vitest";
import * as THREE from "three";
import { harnessTurntableRig } from "./clipExport";

/**
 * These numbers are not arbitrary — they mirror
 * harness/blenderbench/blender/capture_bpy.py, which places the capture camera at
 * `radius * 3.2` with `elev = radians(20)` around the FULL scene bbox, where
 * `radius = max((maxs - mins).length / 2, 0.5)`. If capture_bpy.py changes, these
 * must change with it or exported clips stop matching turn_NN.png.
 */
describe("harnessTurntableRig", () => {
  const ELEV = (20 * Math.PI) / 180;

  it("matches the harness rig for a unit-ish box", () => {
    // 2x2x2 box centred at the origin → half-diagonal = sqrt(12)/2 ≈ 1.732
    const box = new THREE.Box3(
      new THREE.Vector3(-1, -1, -1),
      new THREE.Vector3(1, 1, 1),
    );
    const bboxRadius = Math.sqrt(12) / 2;
    const dist = bboxRadius * 3.2;

    const rig = harnessTurntableRig(box);
    expect(rig.center.toArray()).toEqual([0, 0, 0]);
    expect(rig.radius).toBeCloseTo(dist * Math.cos(ELEV), 6);
    expect(rig.elevation).toBeCloseTo(dist * Math.sin(ELEV), 6);
  });

  it("floors tiny scenes at the harness minimum radius of 0.5", () => {
    const box = new THREE.Box3(
      new THREE.Vector3(-0.01, -0.01, -0.01),
      new THREE.Vector3(0.01, 0.01, 0.01),
    );
    const dist = 0.5 * 3.2;
    const rig = harnessTurntableRig(box);
    expect(rig.radius).toBeCloseTo(dist * Math.cos(ELEV), 6);
  });

  it("frames the FULL bbox, so a ground plane pushes the camera out", () => {
    // The defining property of this mode: a big flat plane dominates the box and
    // the subject reads small — exactly as it does in turn_NN.png.
    const subjectOnly = new THREE.Box3(
      new THREE.Vector3(-1, 0, -1),
      new THREE.Vector3(1, 2, 1),
    );
    const withGround = new THREE.Box3(
      new THREE.Vector3(-40, 0, -40),
      new THREE.Vector3(40, 2, 40),
    );
    expect(harnessTurntableRig(withGround).radius).toBeGreaterThan(
      harnessTurntableRig(subjectOnly).radius * 10,
    );
  });

  it("centres on the bbox centre, not the origin", () => {
    const box = new THREE.Box3(
      new THREE.Vector3(4, 0, 4),
      new THREE.Vector3(6, 2, 6),
    );
    expect(harnessTurntableRig(box).center.toArray()).toEqual([5, 1, 5]);
  });
});
