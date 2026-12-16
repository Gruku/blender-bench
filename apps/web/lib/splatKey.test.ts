// User intent: pin the CDN contract for splats: content keys change exactly when the served splat does, and blind ids
// are cacheable yet resolve only for the current content and only with the server secret.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { blindSplatId, isBlindSplatId, resetSplatKeyCaches, resolveBlindSplat, splatContentKey } from "./splatKey";
import { serveSplat } from "./splatServe";

const RUN = "demo-scene__anthropic-claude-sonnet-5__raw__r1__20260101-000000";
const roots: string[] = [];
const prevSecret = process.env.BENCH_ASSET_SECRET;

function makeRun(root: string, run = RUN) {
  const splat = path.join(root, run, "splat");
  fs.mkdirSync(path.join(splat, "lod", "0_0"), { recursive: true });
  fs.writeFileSync(path.join(splat, "lod", "lod-meta.json"), '{"lodLevels":1}');
  fs.writeFileSync(path.join(splat, "lod", "0_0", "meta.json"), "{}");
  fs.writeFileSync(path.join(splat, "lod", "0_0", "means_l.webp"), "0123456789");
  fs.writeFileSync(path.join(splat, "views.json"), JSON.stringify({ radius: 3, center: [0, 0, 1] }));
  fs.writeFileSync(path.join(splat, "sky_equirect.png"), "png");
  fs.writeFileSync(path.join(splat, "model.ply"), "HEAVY");
  return splat;
}
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "bench-splat-key-"));
  roots.push(d);
  return d;
}

beforeEach(() => resetSplatKeyCaches());
afterEach(() => {
  if (prevSecret === undefined) delete process.env.BENCH_ASSET_SECRET;
  else process.env.BENCH_ASSET_SECRET = prevSecret;
});
afterAll(() => roots.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe("splatContentKey", () => {
  it("changes when the hero render's size changes (the splat camera takes its aspect from it)", () => {
    const splat = makeRun(tmp());
    const renders = path.join(path.dirname(splat), "renders");
    fs.mkdirSync(renders, { recursive: true });
    fs.writeFileSync(path.join(renders, "hero.png"), "aaaa");
    const k0 = splatContentKey(splat);
    fs.writeFileSync(path.join(renders, "hero.png"), "aaaaaaaa");
    expect(splatContentKey(splat)).not.toBe(k0);
  });

  it("is null without a splat and stable for the same bytes in another folder", () => {
    expect(splatContentKey(path.join(tmp(), RUN, "splat"))).toBeNull();
    const a = splatContentKey(makeRun(tmp()));
    const b = splatContentKey(makeRun(tmp()));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(b).toBe(a);
  });

  it("changes when the LOD entry, a LOD file's size or views.json changes", () => {
    const splat = makeRun(tmp());
    const k0 = splatContentKey(splat);
    fs.writeFileSync(path.join(splat, "lod", "0_0", "means_l.webp"), "0123456789AB");
    resetSplatKeyCaches();
    const k1 = splatContentKey(splat);
    expect(k1).not.toBe(k0);
    fs.writeFileSync(path.join(splat, "lod", "lod-meta.json"), '{"lodLevels":2}');
    const k2 = splatContentKey(splat); // stamp changed: no reset needed
    expect(k2).not.toBe(k1);
    fs.writeFileSync(path.join(splat, "views.json"), JSON.stringify({ radius: 4 }));
    expect(splatContentKey(splat)).not.toBe(k2);
  });
});

describe("blind splat ids", () => {
  it("are off without a secret", () => {
    delete process.env.BENCH_ASSET_SECRET;
    expect(blindSplatId(RUN, "abc")).toBeNull();
  });

  it("carry neither the run id nor the public key, and resolve back only for current content", () => {
    process.env.BENCH_ASSET_SECRET = "s".repeat(40);
    const root = tmp();
    const splat = makeRun(root);
    const key = splatContentKey(splat)!;
    const id = blindSplatId(RUN, key)!;
    expect(isBlindSplatId(id)).toBe(true);
    expect(id).not.toContain(key);
    expect(id).not.toMatch(/sonnet|demo/);
    expect(resolveBlindSplat(id, root)).toBe(RUN);
    // Another secret makes another id, so ids cannot be computed from public data.
    process.env.BENCH_ASSET_SECRET = "t".repeat(40);
    expect(blindSplatId(RUN, key)).not.toBe(id);
    expect(resolveBlindSplat(id, root)).toBeNull();
    process.env.BENCH_ASSET_SECRET = "s".repeat(40);
    // Retrained splat: the old id no longer resolves (never a different splat under an immutable URL).
    fs.writeFileSync(path.join(splat, "lod", "lod-meta.json"), '{"lodLevels":9}');
    expect(resolveBlindSplat(id, root, Date.now() + 60_000)).toBeNull();
    expect(resolveBlindSplat("b" + "0".repeat(32), root)).toBeNull();
    expect(resolveBlindSplat("../" + RUN, root)).toBeNull();
  });
});

describe("serveSplat keyed paths", () => {
  const get = (splat: string, segs: string[], opts = {}) => serveSplat(new Request("http://x"), splat, segs, opts);

  it("serves the current key public, immutable and CORS-readable", async () => {
    const splat = makeRun(tmp());
    const key = splatContentKey(splat)!;
    for (const p of [["lod", "lod-meta.json"], ["lod", "0_0", "means_l.webp"], ["views.json"], ["sky_equirect.png"]]) {
      const res = await get(splat, ["k", key, ...p]);
      expect(res.status, p.join("/")).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(res.headers.get("Timing-Allow-Origin")).toBe("*");
    }
  });

  it("serves a stale key's bytes uncached but still CORS-readable, and never caches a 404", async () => {
    const splat = makeRun(tmp());
    const res = await get(splat, ["k", "0000000000000000", "lod", "lod-meta.json"]);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, max-age=60, must-revalidate");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    for (const p of [["model.ply"], ["lod", "0_0", "gone.webp"]]) {
      const miss = await get(splat, ["k", splatContentKey(splat)!, ...p]);
      expect(miss.status, p.join("/")).toBe(404);
      expect(miss.headers.get("Cache-Control")).toBe("no-store");
      expect(miss.headers.get("Access-Control-Allow-Origin")).toBe("*");
    }
    // The plain (same-origin) route keeps no CORS headers.
    expect((await get(splat, ["lod", "lod-meta.json"])).headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("never serves a LOD file that is being rewritten (wrong size) as immutable", async () => {
    const splat = makeRun(tmp());
    const key = splatContentKey(splat)!;
    // A sync truncates and rewrites in place, often restoring the old mtime: the key stamp does not notice.
    fs.writeFileSync(path.join(splat, "lod", "0_0", "means_l.webp"), "01234");
    const partial = await get(splat, ["k", key, "lod", "0_0", "means_l.webp"]);
    expect(partial.status).toBe(200);
    expect(partial.headers.get("Cache-Control")).toBe("private, max-age=60, must-revalidate");
    fs.writeFileSync(path.join(splat, "lod", "0_0", "means_l.webp"), "0123456789");
    const done = await get(splat, ["k", key, "lod", "0_0", "means_l.webp"]);
    expect(done.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
  });

  it("ignores keys on the blind token route but honours the blind-id route's immutable flag without validators", async () => {
    const splat = makeRun(tmp());
    const key = splatContentKey(splat)!;
    expect((await get(splat, ["k", key, "views.json"], { blind: true })).status).toBe(404);
    const res = await get(splat, ["lod", "0_0", "means_l.webp"], { blind: true, immutable: true });
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("ETag")).toBeNull();
    expect(res.headers.get("Last-Modified")).toBeNull();
  });
});
