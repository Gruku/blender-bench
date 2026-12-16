import { describe, it, expect } from "vitest";
import { pickMode, stripActive, viewTiles } from "./viewStrip";
import { renderItems } from "./renderItems";

const f = { hasGlb: false, hasSplat: false, splatOffered: false, splatPending: false };

describe("viewTiles", () => {
  it("offers only views that exist", () => {
    expect(viewTiles(f)).toEqual([]);
    expect(viewTiles({ ...f, hasGlb: true }).map((t) => t.kind)).toEqual(["3d"]);
    expect(viewTiles({ ...f, hasSplat: true }).map((t) => t.kind)).toEqual(["splat"]);
    expect(viewTiles({ ...f, hasGlb: true, hasSplat: true }).map((t) => t.kind)).toEqual(["3d", "splat"]);
  });
  it("shows a splat that is still being made as a disabled tile with its reason", () => {
    const [t] = viewTiles({ ...f, splatPending: true });
    expect(t).toMatchObject({ kind: "splat", enabled: false, note: "none yet" });
    expect(t.title).toMatch(/No splat for this run yet/);
  });
  it("a finished-late splat is clickable (the page takes the offer)", () => {
    expect(viewTiles({ ...f, splatOffered: true })[0]).toMatchObject({ kind: "splat", enabled: true });
  });
});

describe("stripActive / pickMode", () => {
  it("lights the media tile for 2D, the 3D tile for a GLB viewport, SPLAT for a splat viewport, both for BOTH", () => {
    expect(stripActive("2d", false)).toEqual({ item: true, threeD: false, splat: false });
    expect(stripActive("3d", false)).toEqual({ item: false, threeD: true, splat: false });
    expect(stripActive("splat", true)).toEqual({ item: false, threeD: false, splat: true });
    expect(stripActive("both", true)).toEqual({ item: true, threeD: false, splat: true });
  });
  it("a click asks for a change only when the screen does not already show it", () => {
    expect(pickMode("item", "3d", false)).toBe("2d");
    expect(pickMode("item", "splat", true)).toBe("2d");
    expect(pickMode("item", "2d", false)).toBeNull();
    expect(pickMode("item", "both", false)).toBeNull(); // BOTH stays BOTH
    expect(pickMode("3d", "2d", false)).toBe("3d");
    expect(pickMode("3d", "splat", true)).toBe("3d");
    expect(pickMode("3d", "both", false)).toBeNull();
    expect(pickMode("3d", "both", true)).toBeNull(); // BOTH stays BOTH: the caller swaps the viewport medium
    expect(pickMode("splat", "both", false)).toBeNull();
    expect(pickMode("splat", "2d", true)).toBe("splat");
    expect(pickMode("splat", "3d", false)).toBe("splat"); // GLB viewport -> the splat
    expect(pickMode("splat", "splat", true)).toBeNull();
  });
});

describe("renderItems", () => {
  it("drops the turntable stills when asked, keeps animation, hero and orbit in order", () => {
    const frames = ["h", "t1", "t2"];
    expect(renderItems(frames, "a.webm", "o.webm", { turns: false }).map((i) => i.src)).toEqual(["a.webm", "h", "o.webm"]);
    expect(renderItems(frames, null, null).map((i) => i.src)).toEqual(["h", "t1", "t2"]);
  });
});
