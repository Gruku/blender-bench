import { afterAll, beforeAll, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { serveRender } from "./serveArtifact";
import { peekPosterLqip, posterLqip, serveSkyWebp } from "./imageVariants";
let dir: string;
beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-images-"));
  await sharp({ create: { width: 1536, height: 1536, channels: 3, background: "orange" } }).png().toFile(path.join(dir, "hero.png"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
it("shares transformed bytes across blind tokens, preserves original and supports conditional caching", async () => {
  const source = fs.readFileSync(path.join(dir, "hero.png"));
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => serveRender(dir, "hero.png", new Request(`http://x/api/vote-asset/${i}/hero.png?width=160`))));
  const buffers = await Promise.all(responses.map(async r => Buffer.from(await r.arrayBuffer())));
  expect(buffers.every(b => b.equals(buffers[0]))).toBe(true);
  const metadata = await sharp(buffers[0]).metadata();
  expect(metadata.width).toBe(160); expect(metadata.format).toBe("webp");
  expect(fs.readFileSync(path.join(dir, "hero.png"))).toEqual(source);
  const cached = await serveRender(dir, "hero.png", new Request("http://x/?width=160", { headers: { "If-None-Match": responses[0].headers.get("etag")! } }));
  expect(cached.status).toBe(304);
});
it("does not allow arbitrary sizes, filenames or traversal through image transforms", async () => {
  for (const [file, width] of [["hero.png", "9999"], ["../hero.png", "160"], ["metrics.json", "160"]])
    expect((await serveRender(dir, file, new Request(`http://x/?width=${width}`))).status).toBe(404);
});
it("invalidates transformed content when the source changes", async () => {
  const before = await serveRender(dir, "hero.png", new Request("http://x/?width=960"));
  await before.arrayBuffer();
  await sharp({ create: { width: 1200, height: 1200, channels: 3, background: "blue" } }).png().toFile(path.join(dir, "hero.png"));
  const after = await serveRender(dir, "hero.png", new Request("http://x/?width=960"));
  expect(after.headers.get("etag")).not.toBe(before.headers.get("etag"));
  await after.arrayBuffer();
});

it("serves the poster widths 640 and 1280 as WebP and refuses other widths", async () => {
  await sharp({ create: { width: 2000, height: 2000, channels: 3, background: "green" } }).png().toFile(path.join(dir, "big.png"));
  for (const w of [640, 1280]) {
    const res = await serveRender(dir, "big.png", new Request(`http://x/?width=${w}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/webp");
    expect((await sharp(Buffer.from(await res.arrayBuffer())).metadata()).width).toBe(w);
  }
  expect((await serveRender(dir, "hero.png", new Request("http://x/?width=1000"))).status).toBe(404);
});

it("makes a tiny inline LQIP data URI (a few hundred bytes), cached, null for a missing file", async () => {
  const uri = (await posterLqip(path.join(dir, "hero.png")))!;
  expect(uri).toMatch(/^data:image\/webp;base64,/);
  expect(uri.length).toBeLessThan(900);
  expect(await posterLqip(path.join(dir, "hero.png"))).toBe(uri);
  expect(await posterLqip(path.join(dir, "missing.png"))).toBeNull();
  // peek: a miss answers null at once and warms the cache for the next caller.
  await sharp({ create: { width: 64, height: 64, channels: 3, background: "teal" } }).png().toFile(path.join(dir, "fresh.png"));
  expect(peekPosterLqip(path.join(dir, "fresh.png"))).toBeNull();
  await posterLqip(path.join(dir, "fresh.png"));
  expect(peekPosterLqip(path.join(dir, "fresh.png"))).toMatch(/^data:image\/webp/);
});

it("derives a full-size sky WebP far smaller than a noisy PNG; blind responses carry no validators", async () => {
  const noise = Buffer.alloc(512 * 256 * 3);
  let seed = 1;
  for (let i = 0; i < noise.length; i++) { // smooth gradient + film grain: what a rendered sky looks like to a PNG encoder
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    noise[i] = Math.min(255, ((i / 3) % 512) / 3 + (seed >> 16) % 6);
  }
  const png = path.join(dir, "sky.png");
  await sharp(noise, { raw: { width: 512, height: 256, channels: 3 } }).png().toFile(png);
  const open = await serveSkyWebp(png, new Request("http://x/"));
  expect(open.headers.get("etag")).toBeTruthy();
  const body = Buffer.from(await open.arrayBuffer());
  expect((await sharp(body).metadata())).toMatchObject({ width: 512, height: 256, format: "webp" });
  expect(body.length).toBeLessThan(fs.statSync(png).size);
  const blind = await serveSkyWebp(png, new Request("http://x/"), { blind: true });
  expect(blind.headers.get("etag")).toBeNull();
  expect(blind.headers.get("cache-control")).toBe("private, max-age=600");
  await expect(serveSkyWebp(path.join(dir, "nope.png"), new Request("http://x/"))).rejects.toThrow(); // the splat route turns this into a 404 + PNG fallback
});
