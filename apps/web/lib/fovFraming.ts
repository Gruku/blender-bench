// User intent: opening the side texture inspector narrows the 3D canvas, and the camera must keep the whole scene in view (wider
// vertical fov, same horizontal extent) and return to its own fov when the inspector closes, including after the camera was
// reset to the contestant's own fov (Numpad0) while the inspector was open. One object owns the scale applied so far.
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Vertical fov (degrees) that keeps the horizontal extent of `fov` when the aspect narrows from `fromAspect` to `toAspect`. */
export function widenFov(fov: number, fromAspect: number, toAspect: number): number {
  const scale = Math.max(1, fromAspect / toAspect);
  return deg(2 * Math.atan(Math.tan(rad(fov) / 2) * scale));
}

export function createFovFraming() {
  let applied = 1;
  return {
    /** The fov to use now, given the camera's current one (which already carries the scale applied so far). */
    apply(fov: number, fullAspect: number, canvasAspect: number): number {
      const scale = Math.max(1, fullAspect / canvasAspect);
      const next = deg(2 * Math.atan((Math.tan(rad(fov) / 2) * scale) / applied));
      applied = scale;
      return next;
    },
    /** The camera's fov was just set to an unscaled value (contestant camera, scene open): nothing is applied to it yet. */
    reset() {
      applied = 1;
    },
    /** A fov fitted directly to the canvas (hero framing) already carries the scale for this canvas. */
    markApplied(fullAspect: number, canvasAspect: number) {
      applied = Math.max(1, fullAspect / canvasAspect);
    },
  };
}
