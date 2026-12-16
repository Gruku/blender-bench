// User intent: the poster of the SPLAT view is a WebP the media routes resize (640 / 960 / 1280), never a raw PNG.
import { describe, expect, it } from "vitest";
import { imageUrl, posterSrcSet } from "./imageUrl";

describe("posterSrcSet", () => {
  it("builds a 640 / 960 / 1280 srcset on our render and blind-asset routes, with the 1280 as src", () => {
    const p = posterSrcSet("/api/renders/run/hero.png")!;
    expect(p.src).toBe("/api/renders/run/hero.png?width=1280");
    expect(p.srcSet).toBe("/api/renders/run/hero.png?width=640 640w, /api/renders/run/hero.png?width=960 960w, /api/renders/run/hero.png?width=1280 1280w");
    expect(posterSrcSet("/api/vote-asset/tok/hero.png")!.srcSet).toContain("?width=640 640w");
  });
  it("leaves anything else alone (no srcset to invent) and handles no hero", () => {
    expect(posterSrcSet("https://elsewhere/x.png")).toEqual({ src: "https://elsewhere/x.png", srcSet: "" });
    expect(posterSrcSet(null)).toBeNull();
    expect(imageUrl("/api/renders/r/a.webm", 960)).toBe("/api/renders/r/a.webm");
  });
});
