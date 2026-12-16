// User intent: runs without renders/camera.json (or with an orthographic hero) still open the splat at the hero
// camera; the derived camera is correct (axis swap, ortho size) and everything served is numbers-only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseHeroCamera } from "./heroCamera";
import {
  cameraFromGltf, cameraFromViews, heroCameraForSplat, pngSize, projectHeroCamera, quatFromMat3, readGlbJson,
} from "./heroCameraDerive";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-herocam-"));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function glb(json: unknown): Buffer {
  let body = Buffer.from(JSON.stringify(json));
  while (body.length % 4) body = Buffer.concat([body, Buffer.from(" ")]);
  const head = Buffer.alloc(20);
  head.write("glTF", 0, "ascii");
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + body.length, 8);
  head.writeUInt32LE(body.length, 12);
  head.write("JSON", 16, "ascii");
  return Buffer.concat([head, body]);
}
function png(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a", "hex").copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}
const run = (name: string, files: Record<string, Buffer | string>) => {
  const dir = path.join(tmp, name);
  for (const [rel, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
  }
  return dir;
};

const ORTHO_GLTF = {
  nodes: [{ name: "mesh", mesh: 0 }, { name: "Portrait", camera: 0, translation: [1, 2, 3], rotation: [0, 0, 0, 1] }],
  cameras: [{ type: "orthographic", orthographic: { ymag: 5.245, xmag: 4.2, znear: 0.1, zfar: 100 } }],
};

describe("cameraFromGltf", () => {
  it("reads an orthographic camera node (already Y-up) with its half height", () => {
    const c = cameraFromGltf(ORTHO_GLTF, 0.8)!;
    expect(c).toMatchObject({ type: "ORTHO", position: [1, 2, 3], quaternion: [0, 0, 0, 1], ortho_half_height: 5.245, aspect: 0.8 });
    expect(parseHeroCamera(projectHeroCamera(c), { allowOrtho: true })).toMatchObject({ orthoHalfHeight: 5.245 });
  });
  it("reads a perspective node and converts yfov to degrees", () => {
    const c = cameraFromGltf({ nodes: [{ camera: 0 }], cameras: [{ type: "perspective", perspective: { yfov: Math.PI / 2, znear: 0.1 } }] }, 1.5)!;
    expect(c).toMatchObject({ type: "PERSP", fov_y_deg: 90, clip_start: 0.1, clip_end: 5000 });
  });
  it("skips parented (children) and matrix nodes, and anything malformed", () => {
    expect(cameraFromGltf({ nodes: [{ camera: 0, children: [1] }, { name: "x" }], cameras: ORTHO_GLTF.cameras }, 1)).toBeNull();
    expect(cameraFromGltf({ nodes: [{ camera: 0, matrix: new Array(16).fill(0) }], cameras: ORTHO_GLTF.cameras }, 1)).toBeNull();
    expect(cameraFromGltf({ nodes: [{ camera: 0 }], cameras: [{ type: "orthographic", orthographic: { ymag: -1 } }] }, 1)).toBeNull();
    expect(cameraFromGltf(null, 1)).toBeNull();
  });
});

describe("cameraFromViews", () => {
  it("turns the hero view of views.json (Blender Z-up) into a glTF Y-up camera", () => {
    // Camera at (0, -5, 2) looking along +Y (Blender): rotation about X by 90 deg.
    const views = { views: [{ kind: "view" }, { kind: "hero", hfov_deg: 60, shift: [0.1, -0.2], matrix_world: [[1, 0, 0, 0], [0, 0, -1, -5], [0, 1, 0, 2], [0, 0, 0, 1]] }] };
    const c = cameraFromViews(views, 1)!;
    expect(c.position).toEqual([0, 2, 5]); // (x, z, -y)
    expect(c.shift_x).toBe(0.1);
    expect(c.shift_y).toBe(-0.2);
    expect(c.fov_y_deg).toBeCloseTo(60);
    const q = c.quaternion as number[];
    expect(Math.hypot(...q)).toBeCloseTo(1);
    // In glTF Y-up the camera looks down -Z; here it must look from +Z toward the origin, i.e. identity rotation.
    expect(q[3]).toBeCloseTo(1);
  });
  it("derives the vertical FOV from the horizontal one for a landscape hero", () => {
    const views = { views: [{ kind: "hero", hfov_deg: 90, matrix_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }] };
    expect(cameraFromViews(views, 2)!.fov_y_deg).toBeCloseTo((2 * Math.atan(1 / 2) * 180) / Math.PI);
    expect(cameraFromViews(views, 0.5)!.fov_y_deg).toBeCloseTo(90);
  });
  it("is null with no hero view or a bad matrix", () => {
    expect(cameraFromViews({ views: [{ kind: "view" }] }, 1)).toBeNull();
    expect(cameraFromViews({ views: [{ kind: "hero", hfov_deg: 60, matrix_world: [[1]] }] }, 1)).toBeNull();
    expect(cameraFromViews(null, 1)).toBeNull();
  });
});

describe("quatFromMat3", () => {
  it("returns unit quaternions for each branch of the conversion", () => {
    const I = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    expect(quatFromMat3(I)).toEqual([0, 0, 0, 1]);
    for (const m of [[[1, 0, 0], [0, -1, 0], [0, 0, -1]], [[-1, 0, 0], [0, 1, 0], [0, 0, -1]], [[-1, 0, 0], [0, -1, 0], [0, 0, 1]]]) {
      expect(Math.hypot(...quatFromMat3(m))).toBeCloseTo(1);
    }
  });
});

describe("projectHeroCamera", () => {
  it("keeps only numbers and enums, dropping paths, names and notes", () => {
    const p = projectHeroCamera({
      version: 1, source: "scene.glb camera node \"Portrait | aquarium\"", note: "C:\\runs\\sonnet", type: "ORTHO", position: [1, 2, 3], quaternion: [0, 0, 0, 1],
      ortho_half_height: 5, sensor_fit: "AUTO", shift_x: 0, lens: "x", resolution: [1, 1], fov_y_deg: null, aspect: 1, clip_end: Number.NaN,
    })!;
    expect(Object.keys(p).sort()).toEqual(["aspect", "ortho_half_height", "position", "quaternion", "sensor_fit", "shift_x", "type"]);
    expect(JSON.stringify(p)).not.toMatch(/sonnet|Portrait|runs/);
    expect(projectHeroCamera({ position: [1, 2], quaternion: [0, 0, 0, 1] })).toBeNull();
  });
});

describe("file readers", () => {
  it("reads the JSON chunk of a glb and the size of a png, and fails soft", () => {
    const dir = run("readers", { "a.glb": glb(ORTHO_GLTF), "h.png": png(1024, 1280), "junk.glb": "nope", "junk.png": "nope" });
    expect(readGlbJson(path.join(dir, "a.glb"))).toEqual(ORTHO_GLTF);
    expect(readGlbJson(path.join(dir, "junk.glb"))).toBeNull();
    expect(readGlbJson(path.join(dir, "missing.glb"))).toBeNull();
    expect(pngSize(path.join(dir, "h.png"))).toEqual({ width: 1024, height: 1280 });
    expect(pngSize(path.join(dir, "junk.png"))).toBeNull();
  });
});

describe("heroCameraForSplat (precedence)", () => {
  const views = JSON.stringify({ views: [{ kind: "hero", hfov_deg: 60, matrix_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] }] });
  it("uses the recorded camera.json when it has one", () => {
    const rec = { type: "PERSP", position: [9, 9, 9], quaternion: [0, 0, 0, 1], fov_y_deg: 33, aspect: 1, source: "model", secret: "x" };
    const dir = run("recorded", { "renders/camera.json": JSON.stringify(rec), "renders/hero.png": png(100, 100), "scene.glb": glb(ORTHO_GLTF) });
    const c = heroCameraForSplat(dir)!;
    expect(c).toMatchObject({ position: [9, 9, 9], fov_y_deg: 33 });
    expect(c.secret).toBeUndefined();
    expect(c.source).toBeUndefined();
  });
  it("uses a recorded ORTHO camera.json too", () => {
    const rec = { type: "ORTHO", position: [1, 2, 3], quaternion: [0, 0, 0, 1], fov_y_deg: null, ortho_scale: 10, aspect: 1 };
    const dir = run("recorded-ortho", { "renders/camera.json": JSON.stringify(rec) });
    expect(heroCameraForSplat(dir)).toMatchObject({ type: "ORTHO", ortho_scale: 10 });
  });
  it("without camera.json takes the exported GLB's camera (orthographic included) at the hero's aspect", () => {
    const dir = run("glb", { "renders/hero.png": png(800, 1000), "scene.glb": glb(ORTHO_GLTF), "splat/views.json": views });
    const c = heroCameraForSplat(dir)!;
    expect(c).toMatchObject({ type: "ORTHO", ortho_half_height: 5.245, aspect: 0.8 });
  });
  it("falls back to the splat's own hero view, and to nothing when there is no hero render to size it", () => {
    const dir = run("views", { "renders/hero.png": png(1000, 1000), "splat/views.json": views });
    const c = heroCameraForSplat(dir)!;
    expect(c.type).toBe("PERSP");
    expect(c.fov_y_deg).toBeCloseTo(60);
    expect(heroCameraForSplat(run("bare", { "splat/views.json": views }))).toBeNull();
  });
});

describe("cameraFromGltf with several cameras", () => {
  const cams = [
    { type: "orthographic", orthographic: { ymag: 1 } },
    { type: "orthographic", orthographic: { ymag: 2 } },
  ];
  it("prefers a camera that is a root of the default scene, else the first in node order, always the same one", () => {
    const g = { scene: 0, scenes: [{ nodes: [1] }], nodes: [{ camera: 0 }, { camera: 1 }], cameras: cams };
    expect(cameraFromGltf(g, 1)!.ortho_half_height).toBe(2);
    const noScene = { nodes: [{ camera: 1 }, { camera: 0 }], cameras: cams };
    expect(cameraFromGltf(noScene, 1)!.ortho_half_height).toBe(2);
    expect(cameraFromGltf(noScene, 1)).toEqual(cameraFromGltf(noScene, 1));
  });
});
