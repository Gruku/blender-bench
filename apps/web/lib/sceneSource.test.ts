import { describe, expect, it } from "vitest";
import { clipSceneUrl, initialSceneSource, preferredSceneSource, selectedSceneUrl } from "./sceneSource";

describe("scene source selection", () => {
  it("defaults to RAW even when a baked preview exists (the bake is legacy)", () => {
    expect(initialSceneSource("/scene?source=preview")).toBe("raw");
    expect(selectedSceneUrl("/scene", "/scene?source=preview", initialSceneSource("/scene?source=preview"))).toBe("/scene");
  });

  it("opens BAKED only when asked for it and the bake exists", () => {
    expect(initialSceneSource("/scene?source=preview", "baked")).toBe("baked");
    expect(selectedSceneUrl("/scene", "/scene?source=preview", "baked")).toBe("/scene?source=preview");
    expect(initialSceneSource(null, "baked")).toBe("raw");
    expect(selectedSceneUrl("/scene", null, "baked")).toBe("/scene");
  });

  it("honors an explicit raw selection", () => {
    expect(initialSceneSource("/scene?source=preview", "raw")).toBe("raw");
  });
});

describe("preferredSceneSource", () => {
  it("is RAW for a glb task, with or without a bake or splat", () => {
    for (const hasPreview of [true, false]) for (const hasSplat of [true, false]) {
      expect(preferredSceneSource("glb", { hasPreview, hasSplat })).toBe("raw");
    }
  });

  it("is RAW when the deliverable is unknown", () => {
    expect(preferredSceneSource(null, { hasPreview: true, hasSplat: false })).toBe("raw");
    expect(preferredSceneSource(undefined, { hasPreview: true, hasSplat: false })).toBe("raw");
  });

  it("keeps the bake only for a legacy scene run that has one and no splat yet", () => {
    expect(preferredSceneSource("scene", { hasPreview: true, hasSplat: false })).toBe("baked");
    expect(preferredSceneSource("scene", { hasPreview: true, hasSplat: true })).toBe("raw");
    expect(preferredSceneSource("scene", { hasPreview: false, hasSplat: false })).toBe("raw");
  });
});

describe("clipSceneUrl (clips render GLBs only)", () => {
  it("keeps the bake for a scene task even when the run has a splat", () => {
    expect(clipSceneUrl("scene", "/raw", "/bake")).toBe("/bake");
  });
  it("uses RAW for a glb task, with or without a bake", () => {
    expect(clipSceneUrl("glb", "/raw", "/bake")).toBe("/raw");
    expect(clipSceneUrl("glb", "/raw", null)).toBe("/raw");
  });
  it("uses RAW for a scene run without a bake, and falls back to the bake when there is no raw GLB", () => {
    expect(clipSceneUrl("scene", "/raw", null)).toBe("/raw");
    expect(clipSceneUrl("scene", null, "/bake")).toBe("/bake");
    expect(clipSceneUrl("scene", null, null)).toBeNull();
  });
  it("uses RAW when the task is unknown", () => {
    expect(clipSceneUrl(undefined, "/raw", "/bake")).toBe("/raw");
  });
});
