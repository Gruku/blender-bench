// User intent: open the 3D viewer exactly where the 2D hero render was shot
// (renders/camera.json from the harness), fitting the hero frame inside whatever
// viewport the pane has. Pure helpers, no three import, so they are unit-testable.

/** renders/camera.json, already in glTF/three.js space (Y-up, camera looks -Z). */
export type HeroCamera = {
  source: "model" | "fallback";
  position: [number, number, number];
  /** [x, y, z, w] */
  quaternion: [number, number, number, number];
  /** Vertical FOV (degrees) of the hero frame, sensor-fit already applied. */
  fovY: number;
  /** Hero frame width / height. */
  aspect: number;
  near: number;
  far: number;
  /** Blender lens shift, fractions of the sensor-fit dimension of the hero frame. */
  shiftX: number;
  shiftY: number;
  sensorFit: "AUTO" | "HORIZONTAL" | "VERTICAL";
  /**
   * Half the visible height (world units) of an ORTHOGRAPHIC hero camera at the hero frame's own aspect. Absent for
   * perspective. Only parseHeroCamera(raw, { allowOrtho: true }) ever sets it: the GLB viewer does not opt in.
   */
  orthoHalfHeight?: number;
};

const isNums = (v: unknown, n: number): v is number[] =>
  Array.isArray(v) && v.length === n && v.every((x) => typeof x === "number" && Number.isFinite(x));

/** Placeholder vertical FOV carried by an orthographic hero (never used to project it). */
const ORTHO_PLACEHOLDER_FOV = 50;

/**
 * Half height of a Blender orthographic camera's view at the hero aspect. `ortho_scale` spans the sensor-fit
 * dimension (AUTO = the larger side); an explicit `ortho_half_height` (glTF ymag, already vertical) wins.
 */
function orthoHalfHeightOf(r: Record<string, unknown>, aspect: number, sensorFit: HeroCamera["sensorFit"]): number | null {
  const direct = r.ortho_half_height;
  if (typeof direct === "number" && Number.isFinite(direct) && direct > 0) return direct;
  const scale = r.ortho_scale;
  if (typeof scale !== "number" || !Number.isFinite(scale) || !(scale > 0)) return null;
  const horizontal = sensorFit === "HORIZONTAL" || (sensorFit === "AUTO" && aspect >= 1);
  return horizontal ? scale / 2 / aspect : scale / 2;
}

/**
 * Validate an untrusted camera.json; null for anything unusable (malformed, or orthographic unless the caller opts
 * in: the GLB viewer cannot show an orthographic hero, the splat viewer can).
 */
export function parseHeroCamera(raw: unknown, opts: { allowOrtho?: boolean } = {}): HeroCamera | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!isNums(r.position, 3) || !isNums(r.quaternion, 4)) return null;
  const aspect = typeof r.aspect === "number" && r.aspect > 0 ? r.aspect : 1;
  const sensorFit: HeroCamera["sensorFit"] = r.sensor_fit === "HORIZONTAL" || r.sensor_fit === "VERTICAL" ? r.sensor_fit : "AUTO";
  let fov = r.fov_y_deg;
  let orthoHalfHeight: number | undefined;
  if (r.type === "ORTHO") {
    if (!opts.allowOrtho) return null;
    const half = orthoHalfHeightOf(r, aspect, sensorFit);
    if (half === null) return null;
    orthoHalfHeight = half;
    fov = ORTHO_PLACEHOLDER_FOV;
  }
  if (typeof fov !== "number" || !(fov > 0.1 && fov < 179)) return null;
  const [qx, qy, qz, qw] = r.quaternion;
  if (Math.hypot(qx, qy, qz, qw) < 1e-6) return null;
  return {
    ...(orthoHalfHeight !== undefined ? { orthoHalfHeight } : {}),
    source: r.source === "model" ? "model" : "fallback",
    position: [r.position[0], r.position[1], r.position[2]],
    quaternion: [qx, qy, qz, qw],
    fovY: fov,
    aspect,
    near: typeof r.clip_start === "number" && r.clip_start > 0 ? r.clip_start : 0.1,
    far: typeof r.clip_end === "number" && r.clip_end > 0 ? r.clip_end : 1000,
    shiftX: typeof r.shift_x === "number" && Number.isFinite(r.shift_x) ? r.shift_x : 0,
    shiftY: typeof r.shift_y === "number" && Number.isFinite(r.shift_y) ? r.shift_y : 0,
    sensorFit,
  };
}

/**
 * Half height an orthographic hero shows in a viewport of `viewportAspect`: the hero frame's own height, or, in a
 * narrower viewport, the height that keeps its full width visible (same rule as fitFovToViewport).
 */
export function fitOrthoHalfHeight(cam: Pick<HeroCamera, "orthoHalfHeight" | "aspect">, viewportAspect: number): number {
  const h = cam.orthoHalfHeight ?? 1;
  return !(viewportAspect > 0) || viewportAspect >= cam.aspect ? h : (h * cam.aspect) / viewportAspect;
}

/** Vertical FOV (degrees) of the perspective that shows the same height as the orthographic hero at `dist`. */
export function orthoEquivalentFov(halfHeight: number, dist: number): number {
  return (2 * Math.atan(halfHeight / Math.max(dist, 1e-6)) * 180) / Math.PI;
}

/**
 * Vertical FOV for a viewport of `viewportAspect` so the hero frame is fully
 * visible: keep the hero's vertical extent when the viewport is at least as wide,
 * otherwise keep its horizontal extent (a narrower viewport would crop the sides).
 */
export function fitFovToViewport(cam: Pick<HeroCamera, "fovY" | "aspect">, viewportAspect: number): number {
  if (!(viewportAspect > 0) || viewportAspect >= cam.aspect) return cam.fovY;
  const tanHalfH = Math.tan((cam.fovY * Math.PI) / 360) * cam.aspect;
  return (2 * Math.atan(tanHalfH / viewportAspect) * 180) / Math.PI;
}

/**
 * Pixel offset for three.js `setViewOffset(w, h, x, y, w, h)` that reproduces
 * Blender's lens shift in a viewport of vpW x vpH showing the fitted hero frame.
 * Blender shifts by a fraction of the sensor-fit dimension (AUTO = the larger
 * side) of the hero frame; positive shift_x moves the frustum right, which is a
 * positive view-offset x, and positive shift_y moves it up (view-offset y is down).
 */
export function lensShiftOffsetPx(
  cam: Pick<HeroCamera, "aspect" | "shiftX" | "shiftY" | "sensorFit">,
  vpW: number,
  vpH: number,
): { x: number; y: number } {
  if (!(vpW > 0 && vpH > 0) || (cam.shiftX === 0 && cam.shiftY === 0)) return { x: 0, y: 0 };
  // Hero frame as shown: fills the viewport height if the viewport is at least as
  // wide as the hero, else fills the width (matches fitFovToViewport).
  const frameH = vpW / vpH >= cam.aspect ? vpH : vpW / cam.aspect;
  const frameW = frameH * cam.aspect;
  const fit = cam.sensorFit === "HORIZONTAL" ? frameW : cam.sensorFit === "VERTICAL" ? frameH : Math.max(frameW, frameH);
  return { x: cam.shiftX * fit, y: -cam.shiftY * fit };
}

/** near/far from camera.json, clamped to sane multiples of the scene size. */
export function clampClip(cam: Pick<HeroCamera, "near" | "far">, maxDim: number): { near: number; far: number } {
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  return {
    near: clamp(cam.near, maxDim / 10000, maxDim / 10),
    far: clamp(cam.far, maxDim * 10, maxDim * 1000),
  };
}
