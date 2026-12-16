// User intent: the public splat route serves exactly the viewer contract (LOD tree, sanitized views.json, sky),
// supports ranges, and can never be talked into model.ply, datasets, status/train json or a path outside splat/.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { GET } from "./route";

const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";

let base = "";
const prevEnv = process.env.BENCH_RUNS_DIR;
beforeAll(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "bench-splat-route-"));
  const splat = path.join(base, RUN, "splat");
  fs.mkdirSync(path.join(splat, "lod", "0_0"), { recursive: true });
  fs.mkdirSync(path.join(splat, "dataset", "images"), { recursive: true });
  fs.writeFileSync(path.join(base, RUN, "metrics.json"), "{}");
  fs.writeFileSync(path.join(splat, "lod", "lod-meta.json"), '{"lodLevels":4}');
  fs.writeFileSync(path.join(splat, "lod", "0_0", "meta.json"), "{}");
  fs.writeFileSync(path.join(splat, "lod", "0_0", "means_l.webp"), "0123456789");
  fs.writeFileSync(path.join(splat, "sky_equirect.png"), "png");
  fs.writeFileSync(path.join(splat, "status.json"), '{"stage":"done"}');
  fs.writeFileSync(path.join(splat, "train.json"), "{}");
  fs.writeFileSync(path.join(splat, "model.ply"), "HEAVY");
  fs.writeFileSync(path.join(splat, "dataset", "images", "view_0000.png"), "img");
  fs.writeFileSync(path.join(splat, "views.json"), JSON.stringify({
    scene: "C:\\runs\\sonnet\\scene.blend", res: 1024, radius: 3, center: [0, 0, 1],
    hero_target: [0, 1, 2], bounds: [[-1, -1, 0], [1, 1, 2]], views: [{ name: "view_0000", matrix_world: [[1]] }],
  }));
  process.env.BENCH_RUNS_DIR = base;
});
afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
  if (prevEnv === undefined) delete process.env.BENCH_RUNS_DIR;
  else process.env.BENCH_RUNS_DIR = prevEnv;
});

const call = (run: string, p: string[], headers: Record<string, string> = {}) =>
  GET(new Request("http://x", { headers }), { params: Promise.resolve({ run, path: p }) });

describe("splat route", () => {
  it("serves the LOD entry, a chunk meta and a webp plane with their content types", async () => {
    const meta = await call(RUN, ["lod", "lod-meta.json"]);
    expect(meta.status).toBe(200);
    expect(meta.headers.get("Content-Type")).toBe("application/json");
    expect(await meta.text()).toContain("lodLevels");
    expect((await call(RUN, ["lod", "0_0", "meta.json"])).status).toBe(200);
    const plane = await call(RUN, ["lod", "0_0", "means_l.webp"]);
    expect(plane.headers.get("Content-Type")).toBe("image/webp");
    expect(plane.headers.get("Accept-Ranges")).toBe("bytes");
  });

  it("serves byte ranges of chunk files", async () => {
    const res = await call(RUN, ["lod", "0_0", "means_l.webp"], { Range: "bytes=2-4" });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe("234");
  });

  it("serves the sky and a views.json that carries no .blend path, no model slug and no camera set", async () => {
    const sky = await call(RUN, ["sky_equirect.png"]);
    expect(sky.headers.get("Content-Type")).toBe("image/png");
    const raw = await (await call(RUN, ["views.json"])).text();
    expect(raw).not.toMatch(/scene|sonnet|blend|matrix_world/);
    // lod_sizes: bytes of lod-meta.json ("") and of each chunk dir, the loading indicator's denominators.
    expect(JSON.parse(raw)).toEqual({
      hero_target: [0, 1, 2], center: [0, 0, 1], radius: 3, bounds: [[-1, -1, 0], [1, 1, 2]],
      lod_sizes: { "": 15, "0_0": 12 },
    });
  });

  it("keeps only the viewer up-axis flags from a viewer block", async () => {
    const p = path.join(base, RUN, "splat", "views.json");
    const prev = fs.readFileSync(p, "utf8");
    fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(prev), viewer: { up: "z", lod_up: "z", renderer: "x", bytes: 1 } }));
    const body = JSON.parse(await (await call(RUN, ["views.json"])).text());
    fs.writeFileSync(p, prev);
    expect(body.viewer).toEqual({ up: "z", lod_up: "z" });
  });

  it("404s everything outside the contract: model.ply, datasets, status/train json, traversal, junk", async () => {
    const denied: string[][] = [
      ["model.ply"], ["dataset", "images", "view_0000.png"], ["status.json"], ["train.json"],
      ["lod"], ["lod", "..", "model.ply"], ["..", "metrics.json"], ["lod", "%2e%2e", "model.ply"],
      ["lod", "0_0", "..", "..", "model.ply"], ["lod", "a\\b.json"], ["lod", "x.ply"], [],
    ];
    for (const p of denied) expect((await call(RUN, p)).status, p.join("/")).toBe(404);
  });

  it("404s a malformed or unknown run id", async () => {
    expect((await call("not-a-run", ["views.json"])).status).toBe(404);
    expect((await call(RUN.replace("000000", "999999"), ["views.json"])).status).toBe(404);
  });

  it("404s a run without a splat tree", async () => {
    const other = "demo-scene__anthropic-claude-sonnet-5__raw__r2__20260101-000100";
    fs.mkdirSync(path.join(base, other), { recursive: true });
    expect((await call(other, ["lod", "lod-meta.json"])).status).toBe(404);
  });
});

describe("derived files: sky WebP and hero camera", () => {
  const RUN2 = "demo-scene__anthropic-claude-sonnet-5__raw__r3__20260101-000200";
  const glb = (json: unknown) => {
    let body = Buffer.from(JSON.stringify(json));
    while (body.length % 4) body = Buffer.concat([body, Buffer.from(" ")]);
    const head = Buffer.alloc(20);
    head.write("glTF", 0, "ascii");
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(20 + body.length, 8);
    head.writeUInt32LE(body.length, 12);
    head.write("JSON", 16, "ascii");
    return Buffer.concat([head, body]);
  };
  beforeAll(async () => {
    const dir = path.join(base, RUN2);
    fs.mkdirSync(path.join(dir, "splat", "lod"), { recursive: true });
    fs.mkdirSync(path.join(dir, "renders"), { recursive: true });
    fs.writeFileSync(path.join(dir, "metrics.json"), "{}");
    fs.writeFileSync(path.join(dir, "splat", "lod", "lod-meta.json"), "{}");
    fs.writeFileSync(path.join(dir, "splat", "views.json"), JSON.stringify({ hero_target: [0, 1, 2] }));
    await sharp({ create: { width: 256, height: 128, channels: 3, background: { r: 30, g: 60, b: 120 } } }).png().toFile(path.join(dir, "splat", "sky_equirect.png"));
    await sharp({ create: { width: 80, height: 100, channels: 3, background: "orange" } }).png().toFile(path.join(dir, "renders", "hero.png"));
    fs.writeFileSync(path.join(dir, "scene.glb"), glb({
      nodes: [{ name: "Portrait | aquarium", camera: 0, translation: [1, 2, 3], rotation: [0, 0, 0, 1] }],
      cameras: [{ type: "orthographic", orthographic: { ymag: 4, xmag: 3, znear: 0.1, zfar: 100 } }],
    }));
  });

  it("derives sky_equirect.webp from the PNG on disk, smaller than the PNG, cached with validators", async () => {
    const res = await call(RUN2, ["sky_equirect.webp"]);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
    expect(res.headers.get("ETag")).toBeTruthy();
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect((await sharp(body).metadata()).width).toBe(256); // full size, only re-encoded
    const again = await call(RUN2, ["sky_equirect.webp"], { "If-None-Match": res.headers.get("ETag")! });
    expect(again.status).toBe(304);
  });

  it("404s the WebP when there is no PNG, or when the PNG is not an image (the viewer then falls back to the PNG route)", async () => {
    expect((await call(RUN, ["sky_equirect.webp"])).status).toBe(404); // fixture PNG is the text "png"
    const bare = "demo-scene__anthropic-claude-sonnet-5__raw__r4__20260101-000300";
    fs.mkdirSync(path.join(base, bare, "splat", "lod"), { recursive: true });
    expect((await call(bare, ["sky_equirect.webp"])).status).toBe(404);
  });

  it("serves camera.json: the run's recorded camera, else the exported GLB's (orthographic) camera at the hero's aspect", async () => {
    const derived = JSON.parse(await (await call(RUN2, ["camera.json"])).text());
    expect(derived).toMatchObject({ type: "ORTHO", ortho_half_height: 4, position: [1, 2, 3], aspect: 0.8 });
    expect(JSON.stringify(derived)).not.toMatch(/Portrait|aquarium/);
    fs.writeFileSync(path.join(base, RUN2, "renders", "camera.json"), JSON.stringify({
      type: "PERSP", source: "model", position: [0, 0, 5], quaternion: [0, 0, 0, 1], fov_y_deg: 35, aspect: 1, note: "C:\\runs\\sonnet",
    }));
    const recorded = JSON.parse(await (await call(RUN2, ["camera.json"])).text());
    expect(recorded).toMatchObject({ type: "PERSP", fov_y_deg: 35 });
    expect(JSON.stringify(recorded)).not.toMatch(/sonnet|note|model/);
  });

  it("404s camera.json when nothing can be derived", async () => {
    expect((await call(RUN, ["camera.json"])).status).toBe(404);
  });

  it("answers HEAD-style probes for the late-splat watch with the lod entry only when it exists", async () => {
    expect((await call(RUN2, ["lod", "lod-meta.json"])).status).toBe(200);
    expect((await call("demo-scene__anthropic-claude-sonnet-5__raw__r9__20260101-000900", ["lod", "lod-meta.json"])).status).toBe(404);
  });
});
