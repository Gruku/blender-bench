import { describe, it, expect } from "vitest";
import { viewCaptionText, type PreservedView } from "./clipExport";
import type { OrbitPose } from "./viewerSync";

const pose = (over: Partial<OrbitPose> = {}): OrbitPose => ({
  azimuth: 0,
  polar: Math.PI / 2, // level with the horizon
  radiusRatio: 1,
  targetOffset: { x: 0, y: 0, z: 0 },
  ...over,
});

const view = (p: Partial<OrbitPose> = {}, mode: PreservedView["mode"] = "preview"): PreservedView => ({
  pose: pose(p),
  mode,
});

describe("viewCaptionText", () => {
  it("reports a level, default-distance view in readable units", () => {
    expect(viewCaptionText(view())).toBe("az 0° · el 0° · zoom 1.00× · PREVIEW");
  });

  it("states elevation as degrees above the horizon, not raw polar", () => {
    // polar is measured from straight up, which is not what a reader expects.
    expect(viewCaptionText(view({ polar: Math.PI / 4 }))).toContain("el 45°");
    expect(viewCaptionText(view({ polar: 0 }))).toContain("el 90°"); // straight down
  });

  it("reports looking up from below as a negative elevation", () => {
    expect(viewCaptionText(view({ polar: (3 * Math.PI) / 4 }))).toContain("el -45°");
  });

  it("normalises azimuth into 0..359 so it never reads negative", () => {
    expect(viewCaptionText(view({ azimuth: -Math.PI / 2 }))).toContain("az 270°");
    expect(viewCaptionText(view({ azimuth: 3 * Math.PI }))).toContain("az 180°");
  });

  it("states zoom as a multiple of the pane's own framing distance", () => {
    // Not world units: only the ratio is comparable across differently-scaled models.
    expect(viewCaptionText(view({ radiusRatio: 0.5 }))).toContain("zoom 0.50×");
    expect(viewCaptionText(view({ radiusRatio: 2.25 }))).toContain("zoom 2.25×");
  });

  it("names the shading mode the clip was actually rendered in", () => {
    expect(viewCaptionText(view({}, "scene"))).toContain("SCENE");
    expect(viewCaptionText(view({}, "wire"))).toContain("WIRE");
  });
});
