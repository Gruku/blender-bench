// User intent: first-person fly navigation in the 3D viewer — mouse looks, WASD/QE
// moves — so evaluators can travel inside and through a scene, not only orbit it
// from outside. Pure math (no DOM) so look/move/speed rules stay testable.

import * as THREE from "three";

/** Radians of turn per pixel of mouse travel. */
export const LOOK_SENSITIVITY = 0.0025;
/** Keep pitch just off straight up/down so yaw never flips. */
const PITCH_LIMIT = Math.PI / 2 - 0.01;
/** Base speed in framing distances per second (a model crosses in ~2 s). */
export const BASE_SPEED_RATIO = 0.6;
const FAST_MULT = 4;
const SLOW_MULT = 0.25;
const WHEEL_STEP = 1.2;
export const SPEED_SCALE_MIN = 1 / 32;
export const SPEED_SCALE_MAX = 32;

/** KeyboardEvent.code → movement axis. Blender walk-mode layout (E up, Q down). */
const MOVE_KEYS: Record<string, [x: number, y: number, z: number]> = {
  KeyW: [0, 0, -1],
  ArrowUp: [0, 0, -1],
  KeyS: [0, 0, 1],
  ArrowDown: [0, 0, 1],
  KeyA: [-1, 0, 0],
  ArrowLeft: [-1, 0, 0],
  KeyD: [1, 0, 0],
  ArrowRight: [1, 0, 0],
  KeyE: [0, 1, 0],
  Space: [0, 1, 0],
  KeyQ: [0, -1, 0],
};

/** Keys the fly mode owns while active (swallowed so page shortcuts don't fire). */
export function isFlyKey(code: string): boolean {
  return code in MOVE_KEYS || code === "ShiftLeft" || code === "ShiftRight" || code === "AltLeft" || code === "AltRight";
}

/**
 * Apply a mouse delta to a camera orientation: yaw around world up, pitch around
 * the camera's own right axis, pitch clamped so the view never rolls over the pole.
 */
export function lookRotation(quat: THREE.Quaternion, dx: number, dy: number, sensitivity = LOOK_SENSITIVITY): THREE.Quaternion {
  const euler = new THREE.Euler().setFromQuaternion(quat, "YXZ");
  euler.y -= dx * sensitivity;
  euler.x = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, euler.x - dy * sensitivity));
  euler.z = 0;
  return new THREE.Quaternion().setFromEuler(euler);
}

/**
 * World-space displacement for one frame. Forward/strafe follow the view (true
 * fly — look up and W climbs); Q/E move along world up regardless of pitch.
 * Diagonals are normalised so they are not faster than a single axis.
 */
export function flyDelta(
  quat: THREE.Quaternion,
  pressed: ReadonlySet<string>,
  dt: number,
  speed: number,
): THREE.Vector3 {
  let lx = 0;
  let ly = 0;
  let lz = 0;
  for (const code of pressed) {
    const axis = MOVE_KEYS[code];
    if (!axis) continue;
    lx += axis[0];
    ly += axis[1];
    lz += axis[2];
  }
  const out = new THREE.Vector3();
  if (lx === 0 && ly === 0 && lz === 0) return out;
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(quat).multiplyScalar(lx);
  const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(quat).multiplyScalar(lz);
  out.add(right).add(fwd).add(new THREE.Vector3(0, ly, 0));
  if (out.lengthSq() === 0) return out;
  return out.normalize().multiplyScalar(speed * dt);
}

/** Units/second for this frame: framing-relative base × wheel scale × Shift/Alt. */
export function flySpeed(framingDist: number, scale: number, pressed: ReadonlySet<string>): number {
  let s = framingDist * BASE_SPEED_RATIO * scale;
  if (pressed.has("ShiftLeft") || pressed.has("ShiftRight")) s *= FAST_MULT;
  if (pressed.has("AltLeft") || pressed.has("AltRight")) s *= SLOW_MULT;
  return s;
}

/** Wheel adjusts the persistent speed scale: scroll up = faster, clamped. */
export function scaleSpeed(scale: number, wheelDeltaY: number): number {
  if (wheelDeltaY === 0) return scale;
  const next = wheelDeltaY < 0 ? scale * WHEEL_STEP : scale / WHEEL_STEP;
  return Math.max(SPEED_SCALE_MIN, Math.min(SPEED_SCALE_MAX, next));
}
