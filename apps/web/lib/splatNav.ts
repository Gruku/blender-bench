// User intent: free navigation in the SPLAT view, matching the GLB viewer and the earlier OrbitControls test viewers:
// orbit, pan and wheel-zoom around a pivot, plus first-person fly through the splat. No distance or angle clamps
// beyond what keeps the maths finite. Fly look/move/speed is lib/flyNav.ts, shared with the GLB viewer, not forked.
// Pure (three math only, no DOM, no playcanvas) so it is unit-testable; the engine applies the resulting pose.
import * as THREE from "three";
import { flyDelta, flySpeed, lookRotation } from "./flyNav";

/** Camera pose plus the pivot distance: the pivot always sits on the view ray at `dist` ahead of the camera. */
export type NavState = { pos: THREE.Vector3; quat: THREE.Quaternion; dist: number };

/** Radians per pixel of orbit drag (OrbitControls feel: a full-width drag is about a half turn). */
export const ORBIT_SENSITIVITY = 0.005;
/** Wheel zoom: distance scales by exp(deltaY * this). */
export const ZOOM_PER_WHEEL = 0.001;
const MIN_DIST_RATIO = 1e-3;
const MAX_DIST_RATIO = 1e3;

export function heroNav(
  position: readonly [number, number, number],
  quaternion: readonly [number, number, number, number],
  dist: number,
): NavState {
  return {
    pos: new THREE.Vector3(position[0], position[1], position[2]),
    quat: new THREE.Quaternion(quaternion[0], quaternion[1], quaternion[2], quaternion[3]).normalize(),
    dist,
  };
}

export const cloneNav = (s: NavState): NavState => ({ pos: s.pos.clone(), quat: s.quat.clone(), dist: s.dist });

const forward = (s: NavState) => new THREE.Vector3(0, 0, -1).applyQuaternion(s.quat);
export const pivotOf = (s: NavState) => s.pos.clone().addScaledVector(forward(s), s.dist);

const finite = (s: NavState) =>
  Number.isFinite(s.pos.x + s.pos.y + s.pos.z + s.quat.x + s.quat.y + s.quat.z + s.quat.w + s.dist);

/** Reject any step that would make the pose non-finite: the camera simply stays where it was. */
function guard(prev: NavState, next: NavState): NavState {
  return finite(next) ? next : prev;
}

/** Orbit around the pivot: the view turns by the drag and the camera swings to keep the pivot fixed. Pitch stops at the poles. */
export function orbitBy(s: NavState, dx: number, dy: number, sensitivity = ORBIT_SENSITIVITY): NavState {
  const pivot = pivotOf(s);
  const quat = lookRotation(s.quat, dx, dy, sensitivity);
  const next = { pos: pivot.addScaledVector(new THREE.Vector3(0, 0, -1).applyQuaternion(quat), -s.dist), quat, dist: s.dist };
  return guard(s, next);
}

/** Pan: the scene follows the cursor; `fovYDeg` and `viewportH` (px) give world units per pixel at the pivot. */
export function panBy(s: NavState, dx: number, dy: number, fovYDeg: number, viewportH: number): NavState {
  if (!(viewportH > 0)) return s;
  const perPx = (2 * s.dist * Math.tan((fovYDeg * Math.PI) / 360)) / viewportH;
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(s.quat);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(s.quat);
  const pos = s.pos.clone().addScaledVector(right, -dx * perPx).addScaledVector(up, dy * perPx);
  return guard(s, { ...s, pos });
}

/** Dolly toward / away from the pivot by `factor` (<1 closer). Only the distance is bounded, against 0 and infinity. */
export function zoomBy(s: NavState, factor: number, heroDist: number): NavState {
  const pivot = pivotOf(s);
  const dist = Math.min(heroDist * MAX_DIST_RATIO, Math.max(heroDist * MIN_DIST_RATIO, s.dist * factor));
  const pos = pivot.addScaledVector(forward(s), -dist);
  return guard(s, { pos, quat: s.quat, dist });
}

/** Fly look: turn in place; the pivot follows the view ray. */
export function flyLookBy(s: NavState, dx: number, dy: number): NavState {
  return guard(s, { ...s, quat: lookRotation(s.quat, dx, dy) });
}

/** One fly step from the held keys (flyNav's key map, Shift fast, Alt slow); speed is relative to the hero framing. */
export function flyStep(s: NavState, keys: ReadonlySet<string>, dt: number, heroDist: number, speedScale: number): NavState {
  const d = flyDelta(s.quat, keys, dt, flySpeed(heroDist, speedScale, keys));
  if (d.lengthSq() === 0) return s;
  return guard(s, { ...s, pos: s.pos.clone().add(d) });
}

/**
 * Idle auto-rotate: orbit about the pivot by `degPerS` * dt, the same swing as a horizontal drag (lib/splatIdle.ts
 * owns when and how fast). Keeps the pivot and the distance exactly; only the heading changes.
 */
export function autoOrbitStep(s: NavState, dt: number, degPerS: number): NavState {
  const radians = (degPerS * Math.PI * dt) / 180;
  return orbitBy(s, radians / ORBIT_SENSITIVITY, 0);
}
