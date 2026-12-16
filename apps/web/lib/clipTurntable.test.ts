import { describe, it, expect } from "vitest";
import { poseFromCamera, cameraFromPose, type Framing, type Vec3 } from "./viewerSync";

/**
 * The exporter decomposes a preserved pose into turntable terms (buildPanelScene)
 * and re-composes a camera each frame (aimTurntable). Both live inside a module
 * that needs WebGL to exercise end-to-end, so the MATH is mirrored here exactly
 * and checked against the one property that matters: at t=0 the exported frame
 * must show precisely what the user was looking at. If clipExport's decomposition
 * changes, change this with it.
 */
const DEFAULT_START_ANGLE = Math.PI * 0.25;

function decompose(position: Vec3, target: Vec3, framing: Framing) {
  const dx = position.x - target.x;
  const dz = position.z - target.z;
  return {
    center: target,
    radius: Math.hypot(dx, dz) || framing.dist * 1.15,
    elevation: position.y - target.y,
    startAngle: Math.atan2(dx, dz),
  };
}

function aim(p: ReturnType<typeof decompose>, t: number): Vec3 {
  const angle = t * Math.PI * 2 + p.startAngle;
  return {
    x: p.center.x + Math.sin(angle) * p.radius,
    y: p.center.y + p.elevation,
    z: p.center.z + Math.cos(angle) * p.radius,
  };
}

const near = (a: Vec3, b: Vec3, digits = 6) => {
  expect(a.x).toBeCloseTo(b.x, digits);
  expect(a.y).toBeCloseTo(b.y, digits);
  expect(a.z).toBeCloseTo(b.z, digits);
};

describe("preserved-view turntable", () => {
  const framing: Framing = { center: { x: 0, y: 0, z: 0 }, dist: 10 };

  it("reproduces the live camera exactly on the first frame", () => {
    const livePos = { x: 7, y: 5, z: -3 };
    const liveTarget = { x: 0.5, y: 1, z: 0 };
    const pose = poseFromCamera(livePos, liveTarget, framing)!;

    const { position, target } = cameraFromPose(pose, framing);
    const p = decompose(position, target, framing);

    near(aim(p, 0), livePos);
  });

  it("returns to the live camera after a full turn (seamless loop)", () => {
    const livePos = { x: 7, y: 5, z: -3 };
    const pose = poseFromCamera(livePos, { x: 0, y: 0, z: 0 }, framing)!;
    const { position, target } = cameraFromPose(pose, framing);
    const p = decompose(position, target, framing);

    near(aim(p, 1), aim(p, 0));
  });

  it("sweeps a LEVEL orbit: height and distance hold all the way round", () => {
    const livePos = { x: 4, y: 9, z: 2 };
    const liveTarget = { x: 0, y: 1, z: 0 };
    const pose = poseFromCamera(livePos, liveTarget, framing)!;
    const { position, target } = cameraFromPose(pose, framing);
    const p = decompose(position, target, framing);

    const first = aim(p, 0);
    for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      const f = aim(p, t);
      expect(f.y).toBeCloseTo(first.y, 6); // same height
      expect(Math.hypot(f.x - target.x, f.z - target.z)).toBeCloseTo(
        Math.hypot(first.x - target.x, first.z - target.z),
        6,
      ); // same horizontal radius
    }
  });

  it("orbits the user's PANNED target, not the model centre", () => {
    const liveTarget = { x: 30, y: 0, z: 0 }; // panned well off-centre
    const livePos = { x: 30, y: 5, z: 12 };
    const pose = poseFromCamera(livePos, liveTarget, framing)!;
    const { position, target } = cameraFromPose(pose, framing);
    const p = decompose(position, target, framing);

    near(p.center as Vec3, liveTarget);
    near(aim(p, 0), livePos);
  });

  it("keeps the live view when the same pose is applied to a bigger, distant model", () => {
    // The batch case: pane A's view, applied to a different scene. It must land
    // framed on THAT model, at the same relative distance -- not in empty space.
    const small: Framing = { center: { x: 0, y: 0, z: 0 }, dist: 2 };
    const big: Framing = { center: { x: 500, y: 0, z: -200 }, dist: 200 };
    const pose = poseFromCamera({ x: 0, y: 0, z: 4 }, { x: 0, y: 0, z: 0 }, small)!;

    const { position, target } = cameraFromPose(pose, big);
    const p = decompose(position, target, big);
    const frame = aim(p, 0);

    near(target, big.center);
    expect(Math.hypot(frame.x - target.x, frame.z - target.z)).toBeCloseTo(400, 4);
  });

  // Degenerate: looking straight down leaves no horizontal radius to orbit, so
  // the fallback kicks in and the first frame CANNOT match the live view. Pinned
  // so the compromise is explicit rather than a surprise.
  it("falls back to a default radius when looking straight down, and says so", () => {
    const livePos = { x: 0, y: 10, z: 0 };
    const liveTarget = { x: 0, y: 0, z: 0 };
    const pose = poseFromCamera(livePos, liveTarget, framing)!;
    const { position, target } = cameraFromPose(pose, framing);
    const p = decompose(position, target, framing);

    expect(p.radius).toBeCloseTo(framing.dist * 1.15, 4); // fallback, not 0
    const frame = aim(p, 0);
    expect(frame.y).toBeCloseTo(10, 4); // height IS still preserved
    // ...but the camera is pushed out to the fallback radius rather than sitting
    // directly overhead, so a top-down clip orbits instead of staying top-down.
    expect(Math.hypot(frame.x, frame.z)).toBeGreaterThan(1);
  });
});
