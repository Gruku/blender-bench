// User intent: the blind splat route resolves an opaque token to a run and serves the same contract as the public
// route while leaking nothing a voter could use to learn the contestant: no run id, slug or path in the
// body or headers, no validators or content keys, no long-lived or shared caching.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { GET } from "./route";
import { mintToken } from "@/lib/voteTokens";
import { blindSplatId, resetSplatKeyCaches, splatContentKey } from "@/lib/splatKey";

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

const call = (token: string, p: string[], headers: Record<string, string> = {}) =>
  GET(new Request("http://x", { headers }), { params: Promise.resolve({ token, path: p }) });

const headerDump = (res: Response) => [...res.headers.entries()].map(([k, v]) => `${k}: ${v}`).join("\n");

describe("vote-splat route", () => {
  it("serves the contract by token", async () => {
    const token = mintToken(RUN);
    expect((await call(token, ["lod", "lod-meta.json"])).status).toBe(200);
    expect((await call(token, ["lod", "0_0", "means_l.webp"], { Range: "bytes=0-3" })).status).toBe(206);
    expect((await call(token, ["sky_equirect.png"])).status).toBe(200);
    expect((await call(token, ["views.json"])).status).toBe(200);
  });

  it("leaks neither the run id, model slug nor .blend path in bodies or headers", async () => {
    const token = mintToken(RUN);
    for (const p of [["views.json"], ["lod", "lod-meta.json"], ["sky_equirect.png"], ["lod", "0_0", "means_l.webp"]]) {
      const res = await call(token, p);
      const text = (await res.text()) + headerDump(res);
      expect(text, p.join("/")).not.toMatch(/sonnet|anthropic|demo-scene|blend|20260101/i);
    }
  });

  it("is blind-cached: private, no validators, no immutable cache", async () => {
    const token = mintToken(RUN);
    for (const p of [["views.json"], ["lod", "lod-meta.json"], ["lod", "0_0", "means_l.webp"], ["sky_equirect.png"]]) {
      const res = await call(token, p);
      const cc = res.headers.get("Cache-Control") ?? "";
      expect(cc, p.join("/")).toMatch(/^private, max-age=600$/);
      expect(cc).not.toMatch(/immutable|public/);
      expect(res.headers.get("ETag")).toBeNull();
      expect(res.headers.get("Last-Modified")).toBeNull();
    }
  });

  it("404s an unknown token and everything outside the contract", async () => {
    expect((await call("not-a-real-token", ["views.json"])).status).toBe(404);
    const token = mintToken(RUN);
    for (const p of [["model.ply"], ["status.json"], ["train.json"], ["dataset", "images", "view_0000.png"], ["lod", "..", "model.ply"], ["..", "metrics.json"]]) {
      expect((await call(token, p)).status, p.join("/")).toBe(404);
    }
  });
});

describe("vote-splat derived files stay blind", () => {
  it("serves the sky WebP and camera.json with no validators, a private 10 minute cache, and no run id, slug or path", async () => {
    const run = "demo-scene__anthropic-claude-sonnet-5__raw__r3__20260101-000200";
    const dir = path.join(base, run);
    fs.mkdirSync(path.join(dir, "splat", "lod"), { recursive: true });
    fs.mkdirSync(path.join(dir, "renders"), { recursive: true });
    await sharp({ create: { width: 64, height: 32, channels: 3, background: "teal" } }).png().toFile(path.join(dir, "splat", "sky_equirect.png"));
    fs.writeFileSync(path.join(dir, "renders", "camera.json"), JSON.stringify({
      type: "PERSP", source: "model", position: [0, 0, 5], quaternion: [0, 0, 0, 1], fov_y_deg: 35, aspect: 1,
    }));
    const token = mintToken(run);
    const sky = await call(token, ["sky_equirect.webp"]);
    expect(sky.status).toBe(200);
    expect(sky.headers.get("Content-Type")).toBe("image/webp");
    expect(sky.headers.get("ETag")).toBeNull();
    expect(sky.headers.get("Last-Modified")).toBeNull();
    expect(sky.headers.get("Cache-Control")).toBe("private, max-age=600");
    expect(headerDump(sky)).not.toMatch(/sonnet|anthropic|demo-scene|20260101/i);
    const cam = await call(token, ["camera.json"]);
    expect(cam.status).toBe(200);
    expect(cam.headers.get("Cache-Control")).toBe("private, max-age=600");
    expect((await cam.text()) + headerDump(cam)).not.toMatch(/sonnet|anthropic|demo-scene|20260101|source|model/i);
  });
});

describe("vote-splat by secret-keyed blind id (CDN)", () => {
  const prev = process.env.BENCH_ASSET_SECRET;
  afterAll(() => {
    if (prev === undefined) delete process.env.BENCH_ASSET_SECRET;
    else process.env.BENCH_ASSET_SECRET = prev;
  });

  it("serves the contract public and immutable, with no validators and nothing naming the run", async () => {
    process.env.BENCH_ASSET_SECRET = "k".repeat(40);
    resetSplatKeyCaches();
    const id = blindSplatId(RUN, splatContentKey(path.join(base, RUN, "splat")))!;
    for (const p of [["views.json"], ["lod", "lod-meta.json"], ["lod", "0_0", "means_l.webp"], ["sky_equirect.png"]]) {
      const res = await call(id, p);
      expect(res.status, p.join("/")).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("ETag")).toBeNull();
      expect(res.headers.get("Last-Modified")).toBeNull();
      expect((await res.text()) + headerDump(res), p.join("/")).not.toMatch(/sonnet|anthropic|demo-scene|blend|20260101/i);
    }
    expect((await call(id, ["model.ply"])).status).toBe(404);
  });

  it("404s (uncached) an unknown id and any id once the secret is gone", async () => {
    process.env.BENCH_ASSET_SECRET = "k".repeat(40);
    const unknown = await call("b" + "f".repeat(32), ["views.json"]);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("Cache-Control")).toBe("no-store");
    const id = blindSplatId(RUN, splatContentKey(path.join(base, RUN, "splat")))!;
    delete process.env.BENCH_ASSET_SECRET;
    expect((await call(id, ["views.json"])).status).toBe(404);
  });
});
