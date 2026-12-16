// User intent: guard the render-shape reading the booth is sized by.
// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
import { pngAspect, webmAspect } from "./heroAspect";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hero-aspect-"));
function png(name: string, w: number, h: number) {
  const head = Buffer.alloc(24);
  head.write("\x89PNG\r\n\x1a\n", 0, "latin1");
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  head.writeUInt32BE(w, 16);
  head.writeUInt32BE(h, 20);
  const file = path.join(dir, name);
  fs.writeFileSync(file, head);
  return file;
}

describe("pngAspect", () => {
  it("reads square and wide renders", () => {
    expect(pngAspect(png("a.png", 1024, 1024))).toBe(1);
    expect(pngAspect(png("b.png", 1920, 1080))).toBeCloseTo(16 / 9);
  });
  it("gives null for a missing or non-PNG file", () => {
    fs.writeFileSync(path.join(dir, "c.png"), "not a png, but long enough to fill the header");
    expect(pngAspect(path.join(dir, "c.png"))).toBeNull();
    expect(pngAspect(path.join(dir, "nope.png"))).toBeNull();
  });
});

describe("webmAspect", () => {
  it("reads the video track size", () => {
    const file = path.join(dir, "v.webm");
    // Video element holding PixelWidth 1024 and PixelHeight 576, as in an ffmpeg-written webm.
    fs.writeFileSync(file, Buffer.from([0x1a, 0x45, 0xe0, 0x9a, 0xb0, 0x82, 0x04, 0x00, 0xba, 0x82, 0x02, 0x40, 0x9a, 0x81, 0x02, 0x00]));
    expect(webmAspect(file)).toBeCloseTo(16 / 9);
  });
  it("gives null without a video size", () => {
    fs.writeFileSync(path.join(dir, "w.webm"), "no video element in here at all");
    expect(webmAspect(path.join(dir, "w.webm"))).toBeNull();
  });
});
