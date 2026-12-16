import { describe, it, expect } from "vitest";
import { isFlatDominant, isHorizontallyDominant, isPlate, isUprightPlate } from "./sceneFraming";

describe("isFlatDominant", () => {
  const sceneHoriz = 40;

  it("excludes a large flat ground/water plane", () => {
    expect(isFlatDominant({ x: 40, y: 0.1, z: 40 }, sceneHoriz)).toBe(true);
  });

  it("keeps a material-baked terrain blob (too tall to read as flat)", () => {
    // scene.preview.glb merges by material, so cabin-pond's ground arrives as a
    // 70x70x70 blob. Pass 1 cannot catch this — isHorizontallyDominant does.
    expect(isFlatDominant({ x: 70, y: 70, z: 70 }, 109)).toBe(false);
  });

  it("keeps a compact tall subject (the cabin)", () => {
    expect(isFlatDominant({ x: 5, y: 4, z: 5 }, sceneHoriz)).toBe(false);
  });

  it("keeps a small flat object that is NOT horizontally dominant (a rug)", () => {
    expect(isFlatDominant({ x: 2, y: 0.05, z: 2 }, sceneHoriz)).toBe(false);
  });

  it("keeps a dominant-but-tall object (a big building)", () => {
    expect(isFlatDominant({ x: 30, y: 20, z: 30 }, sceneHoriz)).toBe(false);
  });

  it("is safe on degenerate (zero-size) meshes", () => {
    expect(isFlatDominant({ x: 0, y: 0, z: 0 }, sceneHoriz)).toBe(false);
  });
});

describe("isPlate", () => {
  // Real numbers from robotic-arm/opus-5: a 16x16 floor plus two 16x16 plates
  // stood on edge, around a 1.74m desk. The upright ones defeated isFlatDominant
  // and kept the framing box at 16 units — the arm rendered as a speck.
  const sceneMax = 16;

  it("catches an upright studio backdrop", () => {
    expect(isPlate({ x: 16, y: 16, z: 0 }, sceneMax)).toBe(true);
  });

  it("catches a side wall on the other axis", () => {
    expect(isPlate({ x: 0, y: 16, z: 16 }, sceneMax)).toBe(true);
  });

  it("catches the ground plane too", () => {
    expect(isPlate({ x: 16, y: 0, z: 16 }, sceneMax)).toBe(true);
  });

  it("keeps the desk the subject sits on (thin, but not scene-spanning)", () => {
    expect(isPlate({ x: 1.74, y: 0.04, z: 0.94 }, sceneMax)).toBe(false);
  });

  it("keeps a large solid object (a building, not a plate)", () => {
    expect(isPlate({ x: 12, y: 10, z: 12 }, sceneMax)).toBe(false);
  });

  it("is safe on degenerate (zero-size) meshes", () => {
    expect(isPlate({ x: 0, y: 0, z: 0 }, sceneMax)).toBe(false);
  });
});

describe("isUprightPlate", () => {
  const sceneMax = 16;

  it("catches backdrops and side walls — what an orbit ends up behind", () => {
    expect(isUprightPlate({ x: 16, y: 16, z: 0 }, sceneMax)).toBe(true);
    expect(isUprightPlate({ x: 0, y: 16, z: 16 }, sceneMax)).toBe(true);
  });

  it("leaves the ground alone — hiding a floor makes the model float", () => {
    expect(isUprightPlate({ x: 16, y: 0, z: 16 }, sceneMax)).toBe(false);
  });

  it("leaves non-plates alone whatever their orientation", () => {
    expect(isUprightPlate({ x: 12, y: 10, z: 12 }, sceneMax)).toBe(false);
    expect(isUprightPlate({ x: 1.74, y: 0.04, z: 0.94 }, sceneMax)).toBe(false);
  });
});

describe("isHorizontallyDominant", () => {
  const sceneHoriz = 109;

  it("catches the baked terrain blobs that defeat the flatness test", () => {
    expect(isHorizontallyDominant({ x: 109, y: 108, z: 109 }, sceneHoriz)).toBe(true);
    expect(isHorizontallyDominant({ x: 70, y: 70, z: 70 }, sceneHoriz)).toBe(true);
  });

  it("leaves the actual subject meshes alone", () => {
    expect(isHorizontallyDominant({ x: 40, y: 38, z: 40 }, sceneHoriz)).toBe(false);
    expect(isHorizontallyDominant({ x: 6, y: 8, z: 6 }, sceneHoriz)).toBe(false);
  });

  it("is safe on degenerate (zero-size) meshes", () => {
    expect(isHorizontallyDominant({ x: 0, y: 0, z: 0 }, sceneHoriz)).toBe(false);
  });
});
