// User intent: a run that predates renders/camera.json (or whose camera.json is missing) must still open the SPLAT
// view at the camera hero.png was shot from, orthographic cameras included. The same scene.glb camera node the
// harness exported, else the splat's own hero view, is turned into a camera.json-shaped record, and every camera
// the splat routes serve (derived or recorded) goes through one numbers-only projection so nothing else leaks.
import fs from "node:fs";
import path from "node:path";

type V3 = [number, number, number];
type Quat = [number, number, number, number];
type Rec = Record<string, unknown>;

const isNums = (v: unknown, n: number): v is number[] =>
  Array.isArray(v) && v.length === n && v.every((x) => typeof x === "number" && Number.isFinite(x));
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Row-major 3x3 rotation -> [x, y, z, w]. */
export function quatFromMat3(m: number[][]): Quat {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const tr = a + e + i;
  let x: number, y: number, z: number, w: number;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    w = s / 4; x = (h - f) / s; y = (c - g) / s; z = (d - b) / s;
  } else if (a > e && a > i) {
    const s = Math.sqrt(1 + a - e - i) * 2;
    w = (h - f) / s; x = s / 4; y = (b + d) / s; z = (c + g) / s;
  } else if (e > i) {
    const s = Math.sqrt(1 + e - a - i) * 2;
    w = (c - g) / s; x = (b + d) / s; y = s / 4; z = (f + h) / s;
  } else {
    const s = Math.sqrt(1 + i - a - e) * 2;
    w = (d - b) / s; x = (c + g) / s; y = (f + h) / s; z = s / 4;
  }
  const n = Math.hypot(x, y, z, w) || 1;
  return [x / n, y / n, z / n, w / n];
}

/**
 * The splat's own hero view (views.json, Blender Z-up) as a glTF Y-up camera. Always perspective: render_views.py
 * renders every view that way, so an orthographic hero is only recoverable from the GLB.
 */
export function cameraFromViews(views: unknown, aspect: number): Rec | null {
  const list = (views as { views?: unknown } | null)?.views;
  const hero = Array.isArray(list) ? (list as Rec[]).find((v) => v?.kind === "hero") : undefined;
  const M = hero?.matrix_world;
  const hfov = num(hero?.hfov_deg);
  if (!hero || !Array.isArray(M) || M.length < 3 || hfov === null || !(hfov > 0.1 && hfov < 179)) return null;
  const rows = (M as unknown[]).slice(0, 3);
  if (!rows.every((r) => isNums(r, 4) || (Array.isArray(r) && r.length >= 4 && r.slice(0, 4).every((x) => typeof x === "number")))) return null;
  const m = rows as number[][];
  // Blender Z-up -> glTF Y-up, (x, y, z) -> (x, z, -y): the rotation `splat-transform -r 90,0,0` bakes into the LOD.
  const C = [[1, 0, 0], [0, 0, 1], [0, -1, 0]];
  const R = [0, 1, 2].map((r) => [0, 1, 2].map((c) => C[r][0] * m[0][c] + C[r][1] * m[1][c] + C[r][2] * m[2][c]));
  const p: V3 = [m[0][3], m[1][3], m[2][3]];
  const tanH = Math.tan((hfov * Math.PI) / 360);
  // views.json renders are square with sensor fit AUTO, so hfov is the hero's horizontal FOV when it is landscape.
  const fovY = aspect >= 1 ? (2 * Math.atan(tanH / aspect) * 180) / Math.PI : hfov;
  const shift = Array.isArray(hero.shift) ? (hero.shift as unknown[]) : [];
  return {
    type: "PERSP", position: [p[0], p[2], -p[1]], quaternion: quatFromMat3(R), fov_y_deg: fovY, aspect,
    shift_x: num(shift[0]) ?? 0, shift_y: num(shift[1]) ?? 0, sensor_fit: "AUTO", clip_start: 0.01, clip_end: 5000,
  };
}

/**
 * The camera node of a glTF JSON (already Y-up), orthographic or perspective. Nodes with a matrix or children are
 * skipped: their world pose would need the parent chain, and a wrong camera is worse than the splat's own view.
 * glTF has no "active camera", so with several cameras this picks deterministically, not necessarily the one the
 * hero render used: cameras that are root nodes of the default scene first, then node order. Exports of these runs
 * carry one camera in practice; a multi-camera export should record renders/camera.json instead.
 */
export function cameraFromGltf(gltf: unknown, aspect: number): Rec | null {
  const g = gltf as { nodes?: Rec[]; cameras?: Rec[] } | null;
  const nodes = Array.isArray(g?.nodes) ? g.nodes : [];
  const scene = (Array.isArray((g as { scenes?: Rec[] } | null)?.scenes) ? (g as { scenes: Rec[] }).scenes : [])[
    typeof (g as { scene?: unknown } | null)?.scene === "number" ? ((g as { scene: number }).scene) : 0
  ];
  const roots = new Set<number>(Array.isArray(scene?.nodes) ? (scene.nodes as unknown[]).filter((n): n is number => typeof n === "number") : []);
  const usable = nodes
    .map((n, i) => ({ n, i }))
    .filter(({ n }) => typeof n?.camera === "number" && !(Array.isArray(n.children) && n.children.length) && !n.matrix);
  const node = (usable.find(({ i }) => roots.has(i)) ?? usable[0])?.n;
  const cam = node ? g?.cameras?.[node.camera as number] : undefined;
  if (!node || !cam) return null;
  const pos = isNums(node.translation, 3) ? (node.translation as number[]) : [0, 0, 0];
  const rot = isNums(node.rotation, 4) ? (node.rotation as number[]) : [0, 0, 0, 1];
  const base = { position: pos, quaternion: rot, aspect, shift_x: 0, shift_y: 0, sensor_fit: "AUTO" };
  const ortho = cam.orthographic as Rec | undefined;
  if (cam.type === "orthographic" && ortho) {
    const ymag = num(ortho.ymag);
    if (ymag === null || !(ymag > 0)) return null;
    return { ...base, type: "ORTHO", ortho_half_height: ymag, clip_start: num(ortho.znear) ?? 0.01, clip_end: num(ortho.zfar) ?? 5000 };
  }
  const persp = cam.perspective as Rec | undefined;
  const yfov = num(persp?.yfov);
  if (!persp || yfov === null || !(yfov > 0)) return null;
  return { ...base, type: "PERSP", fov_y_deg: (yfov * 180) / Math.PI, clip_start: num(persp.znear) ?? 0.01, clip_end: num(persp.zfar) ?? 5000 };
}

/** The JSON chunk of a .glb (header + first chunk only, so a 100 MB GLB is never read whole). Null when unreadable. */
export function readGlbJson(file: string): unknown | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(20);
    if (fs.readSync(fd, head, 0, 20, 0) < 20 || head.toString("ascii", 0, 4) !== "glTF") return null;
    const len = head.readUInt32LE(12);
    if (len <= 0 || len > 64 * 1024 * 1024 || head.toString("ascii", 16, 20) !== "JSON") return null;
    const body = Buffer.alloc(len);
    if (fs.readSync(fd, body, 0, len, 20) < len) return null;
    return JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Width/height of a PNG from its IHDR (the hero render), or null for anything else. */
export function pngSize(file: string): { width: number; height: number } | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const b = Buffer.alloc(24);
    if (fs.readSync(fd, b, 0, 24, 0) < 24 || b.toString("hex", 0, 8) !== "89504e470d0a1a0a") return null;
    const width = b.readUInt32BE(16);
    const height = b.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

const CAMERA_KEYS = ["type", "position", "quaternion", "fov_y_deg", "shift_x", "shift_y", "sensor_fit", "ortho_scale",
  "ortho_half_height", "clip_start", "clip_end", "aspect"] as const;

/** Numbers-and-enums only: what the splat routes may serve of a camera, whatever file it came from. */
export function projectHeroCamera(raw: unknown): Rec | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Rec;
  if (!isNums(r.position, 3) || !isNums(r.quaternion, 4)) return null;
  const out: Rec = {};
  for (const k of CAMERA_KEYS) {
    const v = r[k];
    if (k === "type") {
      if (v === "ORTHO" || v === "PERSP") out[k] = v;
    } else if (k === "sensor_fit") {
      if (v === "AUTO" || v === "HORIZONTAL" || v === "VERTICAL") out[k] = v;
    } else if (k === "position" || k === "quaternion") out[k] = v;
    else if (num(v) !== null) out[k] = v;
  }
  return out;
}

const HERO_RENDERS = ["hero.png"];

/**
 * The hero camera of a run for the splat viewer: renders/camera.json when present; otherwise the exported GLB's
 * camera node; otherwise the splat's own hero view. Always projected, never raw.
 */
export function heroCameraForSplat(runDir: string): Rec | null {
  const recorded = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(runDir, "renders", "camera.json"), "utf8")) as unknown;
    } catch {
      return null;
    }
  })();
  const direct = projectHeroCamera(recorded);
  if (direct && ((direct.type === "ORTHO" && (direct.ortho_half_height || direct.ortho_scale)) || typeof direct.fov_y_deg === "number")) return direct;

  const size = HERO_RENDERS.map((f) => pngSize(path.join(runDir, "renders", f))).find(Boolean) ?? null;
  if (!size) return null;
  const aspect = size.width / size.height;
  const fromGlb = cameraFromGltf(readGlbJson(path.join(runDir, "scene.glb")), aspect);
  if (fromGlb) return projectHeroCamera(fromGlb);
  let views: unknown = null;
  try {
    views = JSON.parse(fs.readFileSync(path.join(runDir, "splat", "views.json"), "utf8"));
  } catch {
    /* no views */
  }
  return projectHeroCamera(cameraFromViews(views, aspect));
}
