// User intent: pin the two-stage loading indicator's maths: real bytes over real sizes, held below 100% until the
// loader itself says a stage is done, and honest ("not measurable") when the server sent no sizes.
import { describe, expect, it } from "vitest";
import { computeProgress, lodDirOf, mb, parseLodMeta, parseLodSizes, tally } from "./splatLoad";

const META = parseLodMeta({ filenames: ["3_0/meta.json", "0_0/meta.json", "1_0/meta.json"] })!;
const SIZES = { "": 1000, "3_0": 9000, "0_0": 80000, "1_0": 10000 }; // total 100000
const BASE = "https://x.test/api/splat/run/lod/";

describe("PREVIEW waits for the coarsest level, wherever lod-meta lists it", () => {
  // Real lod-meta.json orders: deepseek goldfish [0_0, 2_0, 1_0, 3_0], cabin-pond [1_0, 0_0, ...].
  it("picks the highest level directory from an unordered list", () => {
    expect(parseLodMeta({ filenames: ["0_0/meta.json", "2_0/meta.json", "1_0/meta.json", "3_0/meta.json"] })!.previewDir).toBe("3_0");
    expect(parseLodMeta({ filenames: ["1_0/meta.json", "0_0/meta.json", "2_0/meta.json"] })!.previewDir).toBe("2_0");
    expect(parseLodMeta({ filenames: ["a/meta.json", "b/meta.json"] })!.previewDir).toBe("a");
  });
  it("PREVIEW moves with the coarsest level's bytes, not the first listed", () => {
    const meta = parseLodMeta({ filenames: ["0_0/meta.json", "2_0/meta.json", "1_0/meta.json", "3_0/meta.json"] })!;
    const sizes = { "": 1000, "0_0": 80000, "1_0": 10000, "2_0": 5000, "3_0": 9000 };
    const p = computeProgress({ received: { "": 1000, "3_0": 9000 }, sizes, meta, firstReady: false, full: false });
    expect(p.preview).toBeGreaterThan(0.9);
    const q = computeProgress({ received: { "0_0": 40000 }, sizes, meta, firstReady: false, full: false });
    expect(q.preview).toBe(0);
  });
});

describe("parseLodMeta / parseLodSizes", () => {
  it("lists the chunk files in order with their directories; the first is the coarsest", () => {
    expect(META.files[0]).toBe("3_0/meta.json");
    expect(META.dirs).toEqual(["3_0", "0_0", "1_0"]);
  });
  it("rejects anything unusable", () => {
    expect(parseLodMeta(null)).toBeNull();
    expect(parseLodMeta({ filenames: [] })).toBeNull();
    expect(parseLodMeta({ filenames: [3] })).toBeNull();
    expect(parseLodSizes({})).toBeNull();
    expect(parseLodSizes({ lod_sizes: { a: -1, b: "x" } })).toBeNull();
    expect(parseLodSizes({ lod_sizes: { "": 5, "3_0": 7, bad: Number.NaN } })).toEqual({ "": 5, "3_0": 7 });
  });
});

describe("tally (finished requests -> bytes per LOD directory)", () => {
  it("maps a chunk file to its directory and lod-meta.json to the root, and ignores other URLs", () => {
    expect(lodDirOf(BASE + "3_0/means_l.webp", BASE)).toBe("3_0");
    expect(lodDirOf(BASE + "lod-meta.json", BASE)).toBe("");
    expect(lodDirOf(BASE + "0_0/meta.json?x=1", BASE)).toBe("0_0");
    expect(lodDirOf("https://x.test/api/splat/other/lod/3_0/a.webp", BASE)).toBeNull();
    expect(lodDirOf(BASE, BASE)).toBeNull();
    const r: Record<string, number> = {};
    expect(tally(r, BASE + "3_0/a.webp", BASE, 100)).toBe(true);
    expect(tally(r, BASE + "3_0/b.webp", BASE, 50)).toBe(true);
    expect(tally(r, "https://elsewhere/x", BASE, 50)).toBe(false);
    expect(r).toEqual({ "3_0": 150 });
  });
});

describe("computeProgress", () => {
  const base = { sizes: SIZES, meta: META, firstReady: false, full: false };
  it("preview = bytes of the first file (plus lod-meta) over their sizes; full = everything over the total", () => {
    const p = computeProgress({ ...base, received: { "": 1000, "3_0": 4500 } });
    expect(p.phase).toBe("preview");
    expect(p.preview).toBeCloseTo(5500 / 10000);
    expect(p.full).toBeCloseTo(5500 / 100000);
    expect(p).toMatchObject({ receivedBytes: 5500, totalBytes: 100000, measurable: true });
  });
  it("holds below 100% until the loader says the stage is done, then snaps to 1", () => {
    const all = { "": 1000, "3_0": 9000, "0_0": 80000, "1_0": 10000 };
    const held = computeProgress({ ...base, received: all });
    expect(held.preview).toBeLessThan(1);
    expect(held.full).toBeLessThan(1);
    const first = computeProgress({ ...base, received: all, firstReady: true });
    expect(first).toMatchObject({ phase: "full", preview: 1 });
    expect(first.full).toBeLessThan(1);
    expect(computeProgress({ ...base, received: all, firstReady: true, full: true })).toMatchObject({ phase: "done", preview: 1, full: 1 });
  });
  it("is not measurable without server sizes: bars stay at 0 until the events, then complete", () => {
    const p = computeProgress({ received: { "3_0": 999 }, sizes: null, meta: META, firstReady: false, full: false });
    expect(p).toMatchObject({ measurable: false, totalBytes: null, preview: 0, full: 0 });
    expect(computeProgress({ received: {}, sizes: null, meta: null, firstReady: true, full: true })).toMatchObject({ preview: 1, full: 1, phase: "done" });
  });
  it("never leaves 0..1, even when bytes (with headers) exceed the file sizes", () => {
    const p = computeProgress({ ...base, received: { "": 5000, "3_0": 50000, "0_0": 900000 } });
    expect(p.preview).toBeLessThanOrEqual(1);
    expect(p.full).toBeLessThanOrEqual(1);
  });
  it("formats megabytes", () => {
    expect(mb(6576512)).toBe("6.3");
    expect(mb(20 * 1048576)).toBe("20");
  });
});
