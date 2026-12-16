// User intent: the SPLAT view opens exactly at the hero camera and the user then navigates freely (orbit, pan, zoom,
// fly). Pure helpers for that frame, no playcanvas import, so it is unit-testable without a GPU and
// never pulls the engine into the main bundle. Spec: docs/design/2026-11-19-splat-viewer-selection.md.
import { fitFovToViewport, fitOrthoHalfHeight, lensShiftOffsetPx, type HeroCamera } from "./heroCamera";

export type V3 = [number, number, number];

/** Trained-region frame, always in the splat's Y-up space (the LOD is baked Y-up with `-r 90,0,0`). */
export type SplatFrame = {
  heroTarget: V3 | null;
  center: V3 | null;
  radius: number | null;
  bounds: [V3, V3] | null;
  /**
   * Up axis of the LOD tree itself. The runner bakes `-r 90,0,0` into every level, so "y" (default). A tree
   * built without that rotation (a local dev tree) says `viewer.lod_up: "z"` and the engine rotates it upright.
   */
  lodUp: "y" | "z";
  /** Whole-scene context region (ruling 7: zoom-out). Null for legacy files. */
  sceneCenter: V3 | null;
  sceneRadius: number | null;
  /** views.json `subject.method` ("importance-v1" | "bounds-fallback" | "no-hero"); null = legacy file, radius is the old whole-scene bound. */
  subjectMethod: string | null;
};

const isV3 = (v: unknown): v is V3 =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));

/** Blender Z-up to glTF Y-up, the same rotation as `splat-transform -r 90,0,0`: (x, y, z) -> (x, z, -y). */
export const zUpToYUp = ([x, y, z]: V3): V3 => [x, z, -y];

/** The inverse, (x, y, z) -> (x, -z, y): a Y-up world point in the coordinates of a tree that was left Z-up. */
export const yUpToZUp = ([x, y, z]: V3): V3 => [x, -z, y];

/**
 * Parse the sanitized /views.json (lib/splatServe.projectSplatViews). Points are Blender Z-up unless the
 * file says `viewer.up === "y"` (the runner may export them already rotated); they are returned Y-up.
 */
export function parseSplatFrame(raw: unknown): SplatFrame {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const viewer = r.viewer as { up?: unknown; lod_up?: unknown } | undefined;
  const subject = r.subject as { method?: unknown } | undefined;
  const yUp = viewer?.up === "y";
  const fix = (p: unknown): V3 | null => (isV3(p) ? (yUp ? [p[0], p[1], p[2]] : zUpToYUp(p)) : null);
  let bounds: [V3, V3] | null = null;
  if (Array.isArray(r.bounds) && r.bounds.length === 2) {
    const a = fix(r.bounds[0]);
    const b = fix(r.bounds[1]);
    if (a && b) bounds = [a.map((v, i) => Math.min(v, b[i])) as V3, a.map((v, i) => Math.max(v, b[i])) as V3];
  }
  return {
    heroTarget: fix(r.hero_target),
    center: fix(r.center),
    radius: typeof r.radius === "number" && r.radius > 0 ? r.radius : null,
    bounds,
    lodUp: viewer?.lod_up === "z" ? "z" : "y",
    sceneCenter: fix(r.scene_center),
    sceneRadius: typeof r.scene_radius === "number" && r.scene_radius > 0 ? r.scene_radius : null,
    subjectMethod: typeof subject?.method === "string" ? subject.method : null,
  };
}

/** Rotate v by the unit quaternion q = [x, y, z, w]. */
export function rotateByQuat(q: [number, number, number, number], v: V3): V3 {
  const [x, y, z, w] = q;
  const n = Math.hypot(x, y, z, w) || 1;
  const [qx, qy, qz, qw] = [x / n, y / n, z / n, w / n];
  // t = 2 * cross(q.xyz, v); v' = v + w * t + cross(q.xyz, t)
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + qw * tx + (qy * tz - qz * ty),
    v[1] + qw * ty + (qz * tx - qx * tz),
    v[2] + qw * tz + (qx * ty - qy * tx),
  ];
}

/**
 * Distance from the hero camera to the pivot that orbit and zoom turn around: along the hero view axis to the hero
 * target (or the trained-region centre, or the trained radius when neither is in front of the camera). There are no
 * limits around it: navigation is free, see lib/splatNav.ts.
 */
export function heroPivotDistance(cam: Pick<HeroCamera, "position" | "quaternion">, frame: SplatFrame): number {
  const pos = cam.position;
  const fwd = rotateByQuat(cam.quaternion, [0, 0, -1]);
  const along = (p: V3 | null) => (p ? (p[0] - pos[0]) * fwd[0] + (p[1] - pos[1]) * fwd[1] + (p[2] - pos[2]) * fwd[2] : 0);
  let d = along(frame.heroTarget);
  if (!(d > 1e-3)) d = along(frame.center);
  if (!(d > 1e-3)) d = frame.radius ?? 3;
  return d;
}

/**
 * Where `point` (Y-up world) lands in a viewport of `vpAspect` showing the fitted hero frame, as NDC (-1..1, +y up), or
 * null when it is behind the camera. Handles orthographic and perspective heroes; ignores lens shift. Used to check that
 * the splat and the poster agree on where the subject is.
 */
export function projectToNdc(cam: HeroCamera, point: V3, vpAspect: number): { x: number; y: number } | null {
  const [qx, qy, qz, qw] = cam.quaternion;
  const inv: [number, number, number, number] = [-qx, -qy, -qz, qw];
  const v = rotateByQuat(inv, [point[0] - cam.position[0], point[1] - cam.position[1], point[2] - cam.position[2]]);
  const depth = -v[2];
  if (!(depth > 0)) return null;
  const half = cam.orthoHalfHeight !== undefined ? fitOrthoHalfHeight(cam, vpAspect) : depth * Math.tan((fitFovToViewport(cam, vpAspect) * Math.PI) / 360);
  return { x: v[0] / (half * vpAspect), y: v[1] / half };
}

/**
 * Blender lens shift as a PlayCanvas `camera.projectionOffset` (half-frustum units: +x moves the projection
 * window right, +y up). Reuses heroCamera's pixel offset (view-offset sign convention: y down), so the splat
 * view frames the hero exactly like the GLB view does.
 */
export function projectionOffsetFor(
  cam: Pick<HeroCamera, "aspect" | "shiftX" | "shiftY" | "sensorFit">,
  vpW: number,
  vpH: number,
): { x: number; y: number } {
  const px = lensShiftOffsetPx(cam, vpW, vpH);
  if (!(vpW > 0 && vpH > 0)) return { x: 0, y: 0 };
  return { x: (2 * px.x) / vpW + 0, y: (-2 * px.y) / vpH + 0 }; // "+ 0" turns -0 into 0
}

/**
 * Yaw (degrees about +Y) for `scene.skyboxRotation` so the Blender equirect sky lines up with the splat.
 * Blender maps u = 0.5 - atan2(y, x)/2pi (centre = +X, increasing clockwise from above); the engine's equirect
 * decode is u = atan2(-x, z)/2pi + 0.5 after its x flip, and the sky shader samples at q * dir, which differs
 * by a quarter turn: -90. This was derived from the shader source, not seen on a GPU: if the sky sits a
 * quarter turn off the splat's horizon features in the first live check, this is the one number to change.
 */
export const SKY_YAW_DEG = -90;

/**
 * What the viewer fetches, from the route base (`/api/splat/<run>` or the blind token twin). The sky is a list: the WebP
 * the route derives from the PNG (a few KB), then the PNG itself should that fail.
 */
export function splatAssetUrls(base: string, origin: string) {
  const abs = (rel: string) => new URL(`${base.replace(/\/$/, "")}/${rel}`, origin).toString();
  return {
    lodMeta: abs("lod/lod-meta.json"),
    lodBase: abs("lod/"),
    views: abs("views.json"),
    camera: abs("camera.json"),
    sky: [abs("sky_equirect.webp"), abs("sky_equirect.png")],
  };
}
